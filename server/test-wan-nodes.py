"""CPU-only tests for the workbench's ComfyUI custom nodes."""

import importlib.util
import json
import math
from pathlib import Path
import sys
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import torch
from torch.nn.functional import interpolate


NODE_FILE = Path(__file__).resolve().parents[1] / "comfy-node" / "ComfyUI-StageDesk-Tools" / "__init__.py"


def fake_module(name, **members):
    module = ModuleType(name)
    vars(module).update(members)
    return module


def conditioning_set_values(conditioning, values, append=False):
    return [[tokens, {**previous, **{
        key: previous.get(key, []) + value if append else value
        for key, value in values.items()
    }}] for tokens, previous in conditioning]


def resize(image, width, height, mode, crop):
    assert (mode, crop) == ("bilinear", "center")
    return interpolate(image, (height, width), mode=mode, align_corners=False)


def dummy_rays(params, *, width, height, **_):
    return torch.zeros(len(params), height, width, 6)


class WanNodeTests(unittest.TestCase):
    def setUp(self):
        self.management = fake_module(
            "comfy.model_management", unload_all_models=Mock(), soft_empty_cache=Mock(),
            intermediate_device=lambda: torch.device("cpu"), unet_dtype=lambda: torch.float16,
        )
        self.camera = SimpleNamespace(execute=Mock())
        self.fun_control = SimpleNamespace(execute=Mock())
        samplers = fake_module("comfy.samplers")
        latent_formats = fake_module(
            "comfy.latent_formats", Wan21=lambda: SimpleNamespace(process_out=lambda tensor: tensor + 0.25),
        )
        sample = fake_module("comfy.sample")
        comfy = fake_module("comfy", model_management=self.management, sample=sample, samplers=samplers, latent_formats=latent_formats)
        specs = {
            "comfy": comfy,
            "comfy.latent_formats": latent_formats,
            "comfy.model_management": self.management,
            "comfy.sample": sample,
            "comfy.samplers": samplers,
            "comfy.utils": fake_module("comfy.utils", common_upscale=resize),
            "comfy_extras": fake_module("comfy_extras", nodes_camera_trajectory=Mock()),
            "comfy_extras.nodes_wan": fake_module(
                "comfy_extras.nodes_wan", Wan22FunControlToVideo=self.fun_control, WanCameraImageToVideo=self.camera,
            ),
            "node_helpers": fake_module("node_helpers", conditioning_set_values=conditioning_set_values),
            "latent_preview": fake_module("latent_preview"),
            "nodes": fake_module("nodes", KSamplerAdvanced=type("KSamplerAdvanced", (), {})),
        }
        module_spec = importlib.util.spec_from_file_location("minimax_wan_nodes", NODE_FILE)
        self.nodes = importlib.util.module_from_spec(module_spec)
        with patch.dict(sys.modules, specs):
            module_spec.loader.exec_module(self.nodes)

    def test_motion_amplitude_preserves_reference_mask_and_temporal_means(self):
        node = self.nodes.NODE_CLASS_MAPPINGS["Wan22MotionImageToVideo"]()
        encoded = torch.sin(torch.arange(192, dtype=torch.float32) / 11).reshape(1, 16, 3, 2, 2)
        vae = SimpleNamespace(encode=Mock(return_value=encoded))
        conditioning = [[torch.zeros(1), {}]]
        frame = torch.zeros((1, 8, 8, 3))
        clip = object()
        args = (conditioning, conditioning, vae, 16, 16, 9, 2)
        native, _, _ = node.execute(*args, motion_amplitude=1, start_image=frame)
        self.assertIs(native[0][1]["concat_latent_image"], encoded)
        positive, negative, latent = node.execute(*args, motion_amplitude=1.3, start_image=frame, clip_vision_output=clip)
        self.assertEqual(tuple(latent["samples"].shape), (2, 16, 3, 2, 2))
        for result in (positive, negative):
            values = result[0][1]
            self.assertIs(values["clip_vision_output"], clip)
            mask = values["concat_mask"]
            self.assertEqual(tuple(mask.shape), (1, 1, 3, 2, 2))
            self.assertTrue(torch.all(mask[:, :, :1] == 0))
            self.assertTrue(torch.all(mask[:, :, 1:] == 1))
            scaled = values["concat_latent_image"]
            reference = encoded[:, :, :1]
            self.assertTrue(torch.equal(scaled[:, :, :1], reference))
            torch.testing.assert_close(scaled.mean(dim=(1, 3, 4)), encoded.mean(dim=(1, 3, 4)))
            original_delta = encoded[:, :, 1:] - reference
            scaled_delta = scaled[:, :, 1:] - reference
            dims = (1, 3, 4)
            torch.testing.assert_close(scaled_delta - scaled_delta.mean(dims, keepdim=True),
                                       (original_delta - original_delta.mean(dims, keepdim=True)) * 1.3)
        encoded[:, 0, 1:] = 5.9
        encoded[:, 1, 1:] = -5.9
        clamped, _, _ = node.execute(*args, motion_amplitude=1.3, start_image=frame)
        tail = clamped[0][1]["concat_latent_image"][:, :, 1:]
        self.assertEqual(tail.max().item(), 6.0)
        self.assertEqual(tail.min().item(), -6.0)

    def test_unload_passthrough_and_disabled(self):
        node = self.nodes.NODE_CLASS_MAPPINGS["WanStageMemoryUnload"]()
        latent = {"samples": torch.zeros(1)}
        with patch.object(self.nodes.gc, "collect") as collect:
            self.assertIs(node.execute(latent, False)[0], latent)
            self.management.unload_all_models.assert_not_called()
            self.management.soft_empty_cache.assert_not_called()
            collect.assert_not_called()
            self.assertIs(node.execute(latent, True)[0], latent)
            self.management.unload_all_models.assert_called_once()
            collect.assert_called_once()
            self.management.soft_empty_cache.assert_called_once()
        self.assertTrue(math.isnan(node.IS_CHANGED(latent, True)))

    def test_orbit_speed_keeps_the_radius_and_caps_the_total_angle(self):
        camera = self.nodes.Stage3DCameraEmbedding()
        radius, start_elevation, end_elevation = 3.6, 0.1, 0.4
        for side, direction in [("right", 1), ("left", -1)]:
            for speed in [1.8, 3.0]:
                with self.subTest(side=side, speed=speed):
                    angle = direction * 0.75
                    spec = {
                        "preset": f"orbit_{side}",
                        "from": [0, 1.35 + start_elevation, radius],
                        "to": [radius * math.sin(angle), 1.35 + end_elevation, radius * math.cos(angle)],
                    }
                    pose = self.nodes.nodes_camera_trajectory.process_pose_params
                    pose.side_effect = dummy_rays
                    embedding, width, height, length = camera.execute(json.dumps(spec), 16, 16, 81, speed)
                    self.assertEqual((width, height, length), (16, 16, 81))
                    self.assertEqual(tuple(embedding.shape), (1, 24, 21, 16, 16))
                    frames = pose.call_args.args[0]
                    expected_angle = direction * min(0.75 * speed, math.pi / 2)
                    for i, frame in enumerate(frames):
                        x, y, z = (frame[j] for j in (10, 14, 18))  # Translation from the flattened 4×4 pose.
                        t = i / (length - 1)
                        u = t * t * (3 - 2 * t)
                        self.assertAlmostEqual(math.hypot(x, z), radius)
                        self.assertAlmostEqual(math.atan2(x, z), expected_angle * u)
                        self.assertAlmostEqual(y, 1.35 + start_elevation + (end_elevation - start_elevation) * u)

    def test_non_orbit_keeps_linear_speed_scaling(self):
        camera = self.nodes.Stage3DCameraEmbedding()
        pose = self.nodes.nodes_camera_trajectory.process_pose_params
        pose.side_effect = dummy_rays
        spec = {"preset": "custom", "from": [0, 1.45, 3.6], "to": [1, 1.45, 3.6]}
        camera.execute(json.dumps(spec), 16, 16, 5, 1.8)
        self.assertEqual([frame[10] for frame in pose.call_args.args[0]][::2], [0.0, 0.9, 1.8])

    def test_first_last_frames_mask_and_conditioning(self):
        node = self.nodes.NODE_CLASS_MAPPINGS["WanCameraFirstLastToVideo"]()
        start, end = torch.zeros((1, 8, 8, 3)), torch.ones((1, 8, 8, 3))
        camera_conditions, clip_vision_output = torch.ones(1, 24, 3, 16, 16), object()
        encoded = torch.zeros((1, 16, 3, 2, 2))
        vae = SimpleNamespace(encode=Mock(return_value=encoded))  # Wan VAE layout defaults
        positive, negative, latent = node.execute(
            [[torch.zeros(1), {"tag": "positive"}]], [[torch.zeros(1), {"tag": "negative"}]],
            vae, 16, 16, 9, 2, start_image=start, end_image=end,
            camera_conditions=camera_conditions, clip_vision_output=clip_vision_output,
        )
        self.assertEqual(tuple(latent["samples"].shape), (2, 16, 3, 2, 2))
        image = vae.encode.call_args.args[0]
        self.assertTrue(torch.all(image[0] == 0))
        self.assertTrue(torch.all(image[1:-1] == 0.5))
        self.assertTrue(torch.all(image[-1] == 1))
        for conditioning, tag in [(positive, "positive"), (negative, "negative")]:
            values = conditioning[0][1]
            self.assertEqual(values["tag"], tag)
            self.assertIs(values["concat_latent_image"], encoded)
            self.assertIs(values["camera_conditions"], camera_conditions)
            self.assertIs(values["clip_vision_output"], clip_vision_output)
            mask = values["concat_mask"]
            self.assertEqual(tuple(mask.shape), (1, 4, 3, 2, 2))
            temporal = mask.transpose(1, 2).reshape(1, 1, 12, 2, 2)
            self.assertEqual(temporal[0, 0, :, 0, 0].tolist(), [0] * 4 + [1] * 7 + [0])

    def test_start_only_delegates_to_native_camera(self):
        node = self.nodes.WanCameraFirstLastToVideo()
        sentinel = ("positive", "negative", {"samples": torch.empty(0)})
        self.camera.execute.return_value = SimpleNamespace(args=sentinel)
        vae, first, camera = object(), torch.zeros(1, 8, 8, 3), object()
        self.assertEqual(node.execute([], [], vae, 16, 16, 5, 1, start_image=first, camera_conditions=camera), sentinel)
        self.camera.execute.assert_called_once_with(
            [], [], vae, 16, 16, 5, 1, start_image=first, camera_conditions=camera, clip_vision_output=None,
        )

    def test_fun_control_encodes_first_last_reference_and_pose_independently(self):
        node = self.nodes.Wan22FunControlStartImageToVideo()
        self.assertEqual(set(node.INPUT_TYPES()["optional"]), {"start_image", "end_image", "ref_image", "control_video"})
        start = torch.zeros(1, 8, 8, 3)
        end = torch.ones(1, 8, 8, 3)
        ref = torch.full((2, 8, 8, 3), 0.75)
        pose = torch.full((5, 8, 8, 3), 0.125)
        frame_latent = torch.full((1, 16, 3, 2, 2), 2.0)
        pose_latent = torch.full((1, 16, 2, 2, 2), 3.0)
        ref_latent = torch.full((1, 16, 1, 2, 2), 4.0)
        vae = SimpleNamespace(
            latent_channels=16, spacial_compression_encode=lambda: 8,
            encode=Mock(side_effect=[frame_latent, pose_latent, ref_latent]),
        )
        previous_ref = object()
        positive, negative, latent = node.execute(
            [[None, {"reference_latents": [previous_ref]}]], [[None, {}]], vae, 16, 16, 9, 2,
            start_image=start, end_image=end, ref_image=ref, control_video=pose,
        )
        self.fun_control.execute.assert_not_called()
        self.assertEqual(latent["samples"].shape, (2, 16, 3, 2, 2))
        composite, control_images, reference_image = [call.args[0] for call in vae.encode.call_args_list]
        self.assertEqual(composite[:, 0, 0, 0].tolist(), [0] + [0.5] * 7 + [1])
        torch.testing.assert_close(control_images, torch.full((5, 16, 16, 3), 0.125))
        torch.testing.assert_close(reference_image, torch.full((1, 16, 16, 3), 0.75))
        for result in (positive, negative):
            values = result[0][1]
            self.assertEqual(values["concat_mask_index"], 16)
            concat = values["concat_latent_image"]
            torch.testing.assert_close(concat[:, :16, :2], pose_latent.expand(2, -1, -1, -1, -1))
            torch.testing.assert_close(concat[:, :16, 2:], torch.full((2, 16, 1, 2, 2), 0.25))
            torch.testing.assert_close(concat[:, 16:], frame_latent.expand(2, -1, -1, -1, -1))
            mask = values["concat_mask"].transpose(1, 2).reshape(12, 2, 2)
            expected = torch.tensor([0.0] * 4 + [1.0] * 7 + [0.0]).view(12, 1, 1).expand(-1, 2, 2)
            torch.testing.assert_close(mask, expected)
            self.assertIs(values["reference_latents"][-1], ref_latent)
        self.assertIs(positive[0][1]["reference_latents"][0], previous_ref)
        self.assertEqual(len(negative[0][1]["reference_latents"]), 1)

    def test_fun_control_without_end_delegates_to_native(self):
        node = self.nodes.Wan22FunControlStartImageToVideo()
        sentinel = ("positive", "negative", {"samples": torch.empty(0)})
        self.fun_control.execute.return_value = SimpleNamespace(args=sentinel)
        vae, start, ref, pose = object(), object(), object(), object()
        self.assertEqual(node.execute([], [], vae, 16, 16, 5, 1, start, ref, pose), sentinel)
        self.fun_control.execute.assert_called_once_with(
            positive=[], negative=[], vae=vae, width=16, height=16, length=5, batch_size=1,
            start_image=start, ref_image=ref, control_video=pose,
        )

    def test_cfg_patch_waits_for_lazy_model_and_disabled_passes_it_through(self):
        cfg = self.nodes.WanSequentialCFGPatch()
        ready, model = {"samples": torch.zeros(1)}, object()
        self.assertTrue(cfg.INPUT_TYPES()["required"]["model"][1]["lazy"])
        self.assertEqual(cfg.check_lazy_status(None, False, ready), ["model"])
        self.assertEqual(cfg.check_lazy_status(model, False, ready), [])
        self.assertIs(cfg.patch(model, False, ready)[0], model)


if __name__ == "__main__":
    unittest.main(verbosity=2)
