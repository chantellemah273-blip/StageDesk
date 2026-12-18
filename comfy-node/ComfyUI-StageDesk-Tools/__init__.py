import gc
import json
import math

import numpy as np
import torch

import comfy.latent_formats
import comfy.model_management
import comfy.sample
import comfy.samplers
import latent_preview
from comfy.utils import common_upscale
from comfy_extras import nodes_camera_trajectory
from comfy_extras.nodes_wan import Wan22FunControlToVideo, WanCameraImageToVideo
from node_helpers import conditioning_set_values
from nodes import KSamplerAdvanced


class Stage3DCameraEmbedding:
    CATEGORY = "StageDesk/Wan"
    FUNCTION = "execute"
    RETURN_TYPES = ("WAN_CAMERA_EMBEDDING", "INT", "INT", "INT")
    RETURN_NAMES = ("camera_embedding", "width", "height", "length")

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "camera_spec_json": ("STRING", {"default": "{}", "multiline": True}),
                "width": ("INT", {"default": 864, "min": 16, "max": 4096, "step": 16}),
                "height": ("INT", {"default": 480, "min": 16, "max": 4096, "step": 16}),
                "length": ("INT", {"default": 81, "min": 5, "max": 4096, "step": 4}),
            },
            "optional": {"speed": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 5.0, "step": 0.05})},
        }

    def execute(self, camera_spec_json, width, height, length, speed=1.0):
        if (length - 1) % 4:
            raise ValueError("Wan camera length must be 4n + 1")
        spec = json.loads(camera_spec_json)
        if not isinstance(spec, dict):
            raise ValueError("Stage3D camera spec must be a JSON object")

        def vector(key, default):
            value = np.asarray(spec.get(key, default), dtype=np.float64)
            if value.shape != (3,) or not np.isfinite(value).all():
                raise ValueError(f"Invalid Stage3D camera vector: {key}")
            return value

        start = vector("from", [0, 1.45, 3.6])
        end = vector("to", start)
        look_start = vector("lookAtFrom", [0, 1.35, 0])
        look_end = vector("lookAtTo", look_start)
        fov_start = float(spec.get("fov", 43.0))
        fov_end = float(spec.get("fovTo", fov_start))
        if not all(math.isfinite(value) for value in (fov_start, fov_end, speed)):
            raise ValueError("Stage3D camera FOV and speed must be finite")

        orbit = spec.get("preset") in ("orbit_left", "orbit_right")
        if orbit:
            offset_start, offset_end = start - look_start, end - look_end
            angle_start = math.atan2(offset_start[0], offset_start[2])
            angle_end = math.atan2(offset_end[0], offset_end[2])
            angle_delta = (angle_end - angle_start + math.pi) % (2 * math.pi) - math.pi
            effective_delta = max(-math.pi / 2.0, min(math.pi / 2.0, angle_delta * speed))
            radius_start = math.hypot(offset_start[0], offset_start[2])
            radius_end = math.hypot(offset_end[0], offset_end[2])

        cam_params = []
        for frame in range(length):
            t = frame / max(1, length - 1)
            u = t * t * (3.0 - 2.0 * t)
            target = look_start + (look_end - look_start) * u
            # Stage3D's named orbit presets interpolate azimuth and radius.
            if orbit:
                angle = angle_start + effective_delta * u
                radius = radius_start + (radius_end - radius_start) * u
                elevation = offset_start[1] + (offset_end[1] - offset_start[1]) * u
                pos = target + np.array([radius * math.sin(angle), elevation, radius * math.cos(angle)])
            else:
                pos = start + (end - start) * u
                pos = start + (pos - start) * speed
            fov = min(90.0, max(20.0, fov_start + (fov_end - fov_start) * u))

            forward = target - pos
            norm = np.linalg.norm(forward)
            forward = forward / norm if norm else np.array([0.0, 0.0, -1.0])
            world_up = [0, 0, 1] if abs(forward[1]) > 0.999 else [0, 1, 0]
            right = np.cross(forward, world_up)
            right /= np.linalg.norm(right)
            up = np.cross(right, forward)
            c2w = np.eye(4)
            c2w[:3, :3] = np.column_stack((right, -up, forward))
            c2w[:3, 3] = pos

            fy = 1.0 / (2.0 * math.tan(math.radians(fov) / 2.0))
            fx = fy * height / width
            cam_params.append([0.0, fx, fy, 0.5, 0.5, 0.0, 0.0] + c2w.ravel().tolist())

        rays = nodes_camera_trajectory.process_pose_params(
            cam_params, width=width, height=height, original_pose_width=width, original_pose_height=height
        )
        rays = rays.permute(3, 0, 1, 2).unsqueeze(0).to(device=comfy.model_management.intermediate_device())
        rays = torch.cat((rays[:, :, :1].repeat_interleave(4, dim=2), rays[:, :, 1:]), dim=2).transpose(1, 2)
        batch, frames, channels, h, w = rays.shape
        grouped = rays.contiguous().view(batch, frames // 4, 4, channels, h, w).transpose(2, 3)
        embedding = grouped.contiguous().view(batch, frames // 4, channels * 4, h, w).transpose(1, 2)
        target_dtype = comfy.model_management.unet_dtype()
        if target_dtype not in (torch.float16, torch.bfloat16):
            target_dtype = torch.float16
        embedding = embedding.to(dtype=target_dtype)
        return embedding, width, height, length


class WanSequentialCFGPatch:
    CATEGORY = "StageDesk/Wan"
    FUNCTION = "patch"
    RETURN_TYPES = ("MODEL",)
    RETURN_NAMES = ("model",)

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {"model": ("MODEL", {"lazy": True}), "enabled": ("BOOLEAN", {"default": True})},
            "optional": {"stage_ready": ("LATENT",)},
        }

    def check_lazy_status(self, model, enabled=True, stage_ready=None):
        return ["model"] if model is None else []

    def patch(self, model, enabled=True, stage_ready=None):
        if not enabled:
            return (model,)

        patched = model.clone()
        hook = "sampler_calc_cond_batch_function"
        previous = patched.model_options.get(hook)

        def sequential(args):
            conds = args["conds"]
            x = args["input"]
            sub_opts = args["model_options"].copy()
            sub_opts.pop(hook, None)

            def calculate(batch):
                if previous is not None:
                    return previous({**args, "conds": batch, "model_options": sub_opts})
                return comfy.samplers.calc_cond_batch(args["model"], batch, x, args["sigma"], sub_opts)

            if sum(cond is not None for cond in conds) <= 1:
                return calculate(conds)

            return [torch.zeros_like(x) if cond is None else calculate([cond])[0] for cond in conds]

        patched.model_options[hook] = sequential
        return (patched,)


class Wan22FunControlStartImageToVideo:
    CATEGORY = "StageDesk/Wan"
    FUNCTION = "execute"
    RETURN_TYPES = ("CONDITIONING", "CONDITIONING", "LATENT")
    RETURN_NAMES = ("positive", "negative", "latent")

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "positive": ("CONDITIONING",),
                "negative": ("CONDITIONING",),
                "vae": ("VAE",),
                "width": ("INT", {"default": 864, "min": 16, "max": 4096, "step": 16}),
                "height": ("INT", {"default": 480, "min": 16, "max": 4096, "step": 16}),
                "length": ("INT", {"default": 81, "min": 1, "max": 4096, "step": 4}),
                "batch_size": ("INT", {"default": 1, "min": 1, "max": 4096}),
            },
            "optional": {
                "start_image": ("IMAGE",),
                "end_image": ("IMAGE",),
                "ref_image": ("IMAGE",),
                "control_video": ("IMAGE",),
            },
        }

    def execute(self, positive, negative, vae, width, height, length, batch_size,
                start_image=None, ref_image=None, control_video=None, end_image=None):
        if end_image is None:
            output = Wan22FunControlToVideo.execute(
                positive=positive, negative=negative, vae=vae, width=width, height=height,
                length=length, batch_size=batch_size, ref_image=ref_image, start_image=start_image,
                control_video=control_video,
            )
            return tuple(output.args) if hasattr(output, "args") else tuple(output)

        scale = vae.spacial_compression_encode()
        channels = vae.latent_channels
        latent = torch.zeros(
            (batch_size, channels, (length - 1) // 4 + 1, height // scale, width // scale),
            device=comfy.model_management.intermediate_device(),
        )
        latent_format = comfy.latent_formats.Wan22() if channels == 48 else comfy.latent_formats.Wan21()
        concat_latent = latent_format.process_out(torch.zeros_like(latent)).repeat(1, 2, 1, 1, 1)
        image = torch.full((length, height, width, 3), 0.5)
        mask = torch.ones((1, 1, latent.shape[2] * 4, *latent.shape[-2:]))

        def resize(frames):
            return common_upscale(frames.movedim(-1, 1), width, height, "bilinear", "center").movedim(1, -1)[..., :3]

        if start_image is not None and len(start_image):
            start = resize(start_image[:length])
            image[:len(start)] = start
            mask[:, :, :len(start) + 3] = 0.0
        if len(end_image):
            end = resize(end_image[-length:])
            image[-len(end):] = end
            mask[:, :, -len(end):] = 0.0
        concat_latent[:, channels:] = vae.encode(image)

        if control_video is not None and len(control_video):
            control = vae.encode(resize(control_video[:length]))
            concat_latent[:, :channels, :control.shape[2]] = control

        values = {
            "concat_latent_image": concat_latent,
            "concat_mask": mask.view(1, latent.shape[2], 4, *latent.shape[-2:]).transpose(1, 2),
            "concat_mask_index": channels,
        }
        positive = conditioning_set_values(positive, values)
        negative = conditioning_set_values(negative, values)
        if ref_image is not None and len(ref_image):
            reference = {"reference_latents": [vae.encode(resize(ref_image[:1]))]}
            positive = conditioning_set_values(positive, reference, append=True)
            negative = conditioning_set_values(negative, reference, append=True)
        return positive, negative, {"samples": latent}


class WanStageMemoryUnload:
    CATEGORY = "StageDesk/Wan"
    FUNCTION = "execute"
    RETURN_TYPES = ("LATENT",)
    RETURN_NAMES = ("latent",)

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"latent": ("LATENT",), "enabled": ("BOOLEAN", {"default": True})}}

    @classmethod
    def IS_CHANGED(cls, latent, enabled):
        return float("nan") if enabled else False

    def execute(self, latent, enabled=True):
        if enabled:
            comfy.model_management.unload_all_models()
            gc.collect()
            comfy.model_management.soft_empty_cache()
        return (latent,)


class WanCameraFirstLastToVideo:
    CATEGORY = "StageDesk/Wan"
    FUNCTION = "execute"
    RETURN_TYPES = ("CONDITIONING", "CONDITIONING", "LATENT")
    RETURN_NAMES = ("positive", "negative", "latent")

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "positive": ("CONDITIONING",),
                "negative": ("CONDITIONING",),
                "vae": ("VAE",),
                "width": ("INT", {"default": 832, "min": 16, "max": 4096, "step": 16}),
                "height": ("INT", {"default": 480, "min": 16, "max": 4096, "step": 16}),
                "length": ("INT", {"default": 81, "min": 1, "max": 4096, "step": 4}),
                "batch_size": ("INT", {"default": 1, "min": 1, "max": 4096}),
            },
            "optional": {
                "start_image": ("IMAGE",),
                "end_image": ("IMAGE",),
                "camera_conditions": ("WAN_CAMERA_EMBEDDING",),
                "clip_vision_output": ("CLIP_VISION_OUTPUT",),
            },
        }

    def execute(self, positive, negative, vae, width, height, length, batch_size,
                start_image=None, end_image=None, camera_conditions=None, clip_vision_output=None):
        if end_image is None:
            return tuple(WanCameraImageToVideo.execute(
                positive, negative, vae, width, height, length, batch_size,
                start_image=start_image, camera_conditions=camera_conditions,
                clip_vision_output=clip_vision_output,
            ).args)

        scale = getattr(vae, "spacial_compression_encode", lambda: 8)()
        channels = getattr(vae, "latent_channels", 16)
        latent = torch.zeros(
            (batch_size, channels, (length - 1) // 4 + 1, height // scale, width // scale),
            device=comfy.model_management.intermediate_device(),
        )
        image = torch.full((length, height, width, 3), 0.5)
        mask = torch.ones((1, 1, latent.shape[2] * 4, *latent.shape[-2:]))
        if start_image is not None and len(start_image):
            start = common_upscale(start_image[:length].movedim(-1, 1), width, height, "bilinear", "center").movedim(1, -1)
            image[:len(start)] = start[..., :3]
            mask[:, :, :len(start) + 3] = 0.0
        if len(end_image):
            end = common_upscale(end_image[-length:].movedim(-1, 1), width, height, "bilinear", "center").movedim(1, -1)
            image[-len(end):] = end[..., :3]
            mask[:, :, -len(end):] = 0.0

        values = {
            "concat_latent_image": vae.encode(image),
            "concat_mask": mask.view(1, latent.shape[2], 4, *latent.shape[-2:]).transpose(1, 2),
        }
        if camera_conditions is not None:
            values["camera_conditions"] = camera_conditions
        if clip_vision_output is not None:
            values["clip_vision_output"] = clip_vision_output
        return conditioning_set_values(positive, values), conditioning_set_values(negative, values), {"samples": latent}


class Wan22MotionImageToVideo:
    CATEGORY = "StageDesk/Wan"
    FUNCTION = "execute"
    RETURN_TYPES = ("CONDITIONING", "CONDITIONING", "LATENT")
    RETURN_NAMES = ("positive", "negative", "latent")

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "positive": ("CONDITIONING",),
                "negative": ("CONDITIONING",),
                "vae": ("VAE",),
                "width": ("INT", {"default": 832, "min": 16, "max": 4096, "step": 16}),
                "height": ("INT", {"default": 480, "min": 16, "max": 4096, "step": 16}),
                "length": ("INT", {"default": 81, "min": 1, "max": 4096, "step": 4}),
                "batch_size": ("INT", {"default": 1, "min": 1, "max": 4096}),
            },
            "optional": {
                "motion_amplitude": ("FLOAT", {"default": 1.15, "min": 1.0, "max": 1.5, "step": 0.05}),
                "clip_vision_output": ("CLIP_VISION_OUTPUT",),
                "start_image": ("IMAGE",),
            },
        }

    def execute(self, positive, negative, vae, width, height, length, batch_size,
                motion_amplitude=1.15, clip_vision_output=None, start_image=None):
        scale = getattr(vae, "spacial_compression_encode", lambda: 8)()
        channels = getattr(vae, "latent_channels", 16)
        latent = torch.zeros(
            (batch_size, channels, (length - 1) // 4 + 1, height // scale, width // scale),
            device=comfy.model_management.intermediate_device(),
        )
        if start_image is not None and len(start_image):
            start_image = common_upscale(start_image[:length].movedim(-1, 1), width, height, "bilinear", "center").movedim(1, -1)
            image = torch.full((length, height, width, start_image.shape[-1]), 0.5,
                               device=start_image.device, dtype=start_image.dtype)
            image[:len(start_image)] = start_image
            concat_latent_image = vae.encode(image[..., :3])
            start_latent_frames = (len(start_image) - 1) // 4 + 1
            amp = float(motion_amplitude) if motion_amplitude is not None else 1.0
            if amp > 1.0 and concat_latent_image.shape[2] > start_latent_frames:
                base_latent = concat_latent_image[:, :, :start_latent_frames]
                gray_latent = concat_latent_image[:, :, start_latent_frames:]
                ref_frame = base_latent[:, :, -1:]
                diff = gray_latent - ref_frame
                diff_mean = diff.mean(dim=(1, 3, 4), keepdim=True)
                scaled_latent = torch.clamp(ref_frame + (diff - diff_mean) * amp + diff_mean, -6.0, 6.0)
                concat_latent_image = torch.cat([base_latent, scaled_latent], dim=2)

            mask = torch.ones((1, 1, latent.shape[2], *concat_latent_image.shape[-2:]),
                              device=start_image.device, dtype=start_image.dtype)
            mask[:, :, :start_latent_frames] = 0.0
            values = {"concat_latent_image": concat_latent_image, "concat_mask": mask}
            positive = conditioning_set_values(positive, values)
            negative = conditioning_set_values(negative, values)

        if clip_vision_output is not None:
            values = {"clip_vision_output": clip_vision_output}
            positive = conditioning_set_values(positive, values)
            negative = conditioning_set_values(negative, values)
        return positive, negative, {"samples": latent}


class Wan22CinemaSamplerAdvanced(KSamplerAdvanced):
    CATEGORY = "StageDesk/Wan"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {**super().INPUT_TYPES()["required"], "sigmas": ("SIGMAS",)}}

    def sample(self, model, add_noise, noise_seed, steps, cfg, sampler_name, scheduler,
               positive, negative, latent_image, start_at_step, end_at_step,
               return_with_leftover_noise, sigmas):
        spatial = latent_image.get("downscale_ratio_spacial")
        temporal = latent_image.get("downscale_ratio_temporal")
        samples = comfy.sample.fix_empty_latent_channels(model, latent_image["samples"], spatial, temporal)
        disable_noise = add_noise == "disable"
        noise = (comfy.sample.prepare_empty_noise(samples) if disable_noise
                 else comfy.sample.prepare_noise(samples, noise_seed, latent_image.get("batch_index")))
        out = latent_image.copy()
        out.pop("downscale_ratio_spacial", None)
        out.pop("downscale_ratio_temporal", None)
        out["samples"] = comfy.sample.sample(
            model, noise, steps, cfg, sampler_name, scheduler, positive, negative, samples,
            disable_noise=disable_noise, start_step=start_at_step, last_step=end_at_step,
            force_full_denoise=return_with_leftover_noise == "disable",
            noise_mask=latent_image.get("noise_mask"), sigmas=sigmas.clone(),
            callback=latent_preview.prepare_callback(model, steps),
            disable_pbar=not comfy.utils.PROGRESS_BAR_ENABLED, seed=noise_seed,
        )
        return (out,)


NODE_CLASS_MAPPINGS = {
    "Wan22MotionImageToVideo": Wan22MotionImageToVideo,
    "Wan22CinemaSamplerAdvanced": Wan22CinemaSamplerAdvanced,
    "Stage3DCameraEmbedding": Stage3DCameraEmbedding,
    "WanSequentialCFGPatch": WanSequentialCFGPatch,
    "Wan22FunControlStartImageToVideo": Wan22FunControlStartImageToVideo,
    "WanStageMemoryUnload": WanStageMemoryUnload,
    "WanCameraFirstLastToVideo": WanCameraFirstLastToVideo,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "Wan22MotionImageToVideo": "Wan 2.2 Motion Image to Video (PainterI2V)",
    "Wan22CinemaSamplerAdvanced": "Wan 2.2 Cinema KSampler (Explicit Sigmas)",
    "Stage3DCameraEmbedding": "Stage3D Camera Embedding",
    "WanSequentialCFGPatch": "Wan Sequential CFG Patch (8GB Safe)",
    "Wan22FunControlStartImageToVideo": "Wan 2.2 Fun Control (First/Last Frames)",
    "WanStageMemoryUnload": "Wan Stage Memory Unload (32GB Safe)",
    "WanCameraFirstLastToVideo": "Wan Camera First/Last Frame to Video",
}
