# 8GB VRAM Playbook

[简体中文](8GB-VRAM-PLAYBOOK.zh.md) · [Back to Home](../README.md) · [Custom LoRA Guide](CUSTOM-LORA-GUIDE.md) · [Model Recipes](MODEL-RECIPES.md)

This playbook explains how StageDesk is put together to run image generation, editing, video, camera control and upscaling on a consumer **8GB VRAM laptop** such as an RTX 5060 Laptop 8GB, without running out of memory. It describes the real defaults and mechanisms in this repository; it does not claim measured frame rates or timings on any specific machine.

All weights must be obtained from official or otherwise lawful sources and placed where ComfyUI can see them. StageDesk does not bundle weights, ComfyUI, or third-party LoRAs.

## 1. What the defaults already assume

The default file names in `server/models/registry.mjs` and `config/models.example.json` are already a mixed-quantization plan aimed at small VRAM budgets. Read them as a starting recipe, not as mandatory files:

| Config group | Model route(s) | Default weights | Quantization style |
| --- | --- | --- | --- |
| `qwen21_image` | `qwen21_stock_t2i`, `qwen21_stock_edit` | `qwen_image_2.1_int8_convrot.safetensors`, `qwen3vl_8b_w4a8.safetensors`, `qwen_image_2.1_vae_bf16.safetensors` | INT8 DiT + W4A8 text encoder + BF16 VAE |
| `krea2_turbo` | `krea2_turbo` | `krea2_turbo_fp8_scaled.safetensors`, `qwen3vl_4b_fp8_scaled.safetensors`, `qwen_image_vae.safetensors` | FP8 scaled DiT and encoder |
| `generate_image` | `z_image_turbo` (Beta) | `z_image_turbo_nvfp4.safetensors`, `qwen3_4b_z_image_bf16.safetensors`, `ae.safetensors` | NVFP4 DiT + BF16 text encoder |
| `edit_image` | `flux_klein_4b` (Beta) | `flux-2-klein-4b-fp8.safetensors`, `qwen_3_4b.safetensors`, `flux2-vae.safetensors` | FP8 DiT |
| `wan22_cinema` | `wan22_cinema_i2v` (default video) | `wan2.2_i2v_high_noise_14B_Q5_K_M.gguf`, `Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-low-nvfp4.safetensors`, two LightX2V LoRAs, `umt5_xxl_int8_convrot.safetensors`, `wan_2.1_vae.safetensors` | High-noise GGUF Q5_K_M + low-noise NVFP4 + INT8 text encoder |
| `wan22_fun_control` | `wan22_fun_control` | `Wan2.2-Fun-A14B-Control_HighNoise-Q4_K_M.gguf`, `...LowNoise-Q4_K_M.gguf`, LightX2V LoRAs, UMT5 INT8, Wan 2.1 VAE | Dual GGUF Q4_K_M |
| `wan22_fun_camera` | `wan22_fun_camera` | `wan2.2_fun_camera_high_noise_14B_fp8_scaled.safetensors`, `...low_noise...fp8_scaled.safetensors`, LightX2V LoRAs, UMT5 INT8, Wan 2.1 VAE | FP8 scaled |
| `wan22_s2v` | `wan22_s2v` | `wan2.2_s2v_14B_fp8_scaled.safetensors`, `wan2.2_t2v_lightx2v_4steps_lora_v1.1_low_noise.safetensors`, `wav2vec2_large_english_fp16.safetensors`, UMT5 INT8, Wan 2.1 VAE | FP8 S2V + FP16 audio encoder |
| `wan22_video` | `wan22_i2v_lightning` (hidden legacy) | NVFP4 high/low DiT + matching NVFP4 r64 LoRAs, UMT5 INT8, Wan 2.1 VAE | NVFP4 distilled |
| `upscale_video` / `upscale_image` | `seedvr2_upscale` | `seedvr2_ema_3b-Q4_K_M.gguf`, `ema_vae_fp16.safetensors` | GGUF Q4_K_M DiT + FP16 VAE |
| `upscale_video_fast` | `nomos2x_video` | `2xNomosUni_esrgan_multijpg.safetensors` (+ RIFE `rife_v4.26.safetensors` for interpolation) | Lightweight ESRGAN 2× |
| `video_audio` | `mmaudio_v2a` | `mmaudio_large_44k_v2_fp16.safetensors`, VAE, Synchformer, CLIP ViT-H-14 FP16 | FP16 |
| `generate_video` | `minimax_h3_standard` (hidden Beta) | `minimax_h3_fl2va_pruned_w4a8_mixed.safetensors`, `qwen3vl_4b_int8_convrot.safetensors`, `minimax_h3_video_vae_int8_convrot.safetensors`, `mmh3-4b-ClipProj-v3-mlp.safetensors` | W4A8 DiT + INT8 encoder/VAE |
| `vosr2_image` | `vosr2_image` | `bundle: "VOSR2"` | External VOSR 2.0 loader bundle |
| `qwen3_tts` | `qwen3_tts` | `Qwen3-TTS-12Hz-1.7B-VoiceDesign`, `Qwen3-TTS-12Hz-1.7B-Base`, `models_subdir: qwen_tts` | Local Python worker (not bundled) |

## 2. Quantization and weight-mixing principles

### 2.1 Weight formats

| Format | Typical file | How StageDesk loads it | Practical role on 8GB |
| --- | --- | --- | --- |
| GGUF Q4_K_M | `.gguf` | `UnetLoaderGGUF` (ComfyUI-GGUF). In Wan hybrid graphs, files ending in `.gguf` automatically use this loader. | Smallest diffusion weights; good when a 14B model must fit tightly. Expect more quality loss than Q5/Q6. |
| GGUF Q5_K_M | `.gguf` | Same as above. | Better quality than Q4_K_M at a moderate size cost; the default high-noise Wan cinema weight. |
| FP8 scaled | `.safetensors` | `UNETLoader` / `CLIPLoader`. | Good balance for Blackwell-class consumer GPUs when the runtime supports FP8. Default for Krea 2, Wan Control-Camera and Wan S2V. |
| INT8 ConvRot | `.safetensors` | `UNETLoader` / `CLIPLoader`. | Strong compression with modest quality loss for DiTs and text encoders; default for Qwen Image 2.1 and UMT5. |
| W4A8 | `.safetensors` | `UNETLoader` / `CLIPLoader`. | Aggressive weight quantization; useful for large text encoders (`qwen3vl_8b_w4a8`) or the experimental H3 route. |
| NVFP4 | `.safetensors` | `UNETLoader`. | Very small 4-bit weights for Blackwell-generation GPUs; default for Z-Image Turbo and Wan low-noise/Lightning weights. Quality depends on the checkpoint and driver support. |
| BF16 / FP16 | `.safetensors` | `UNETLoader` / `VAELoader` / `CLIPLoader`. | Use for VAEs and small encoders where possible; do not try to hold a full BF16 14B DiT on 8GB. |

### 2.2 Mixing principles that match the shipped graphs

- **Quantize the biggest tensors first, protect the VAE.** Keep the VAE in FP16/BF16 (`*_vae_bf16`, `ema_vae_fp16`, `wan_2.1_vae`) and decode in tiles.
- **High-noise and low-noise passes have different jobs.** `wan22_cinema_i2v` deliberately leaves the high-noise pass undistilled (GGUF Q5_K_M, CFG 3.5, negative prompt) to preserve natural motion and lighting, and uses a distilled NVFP4 low-noise pass with a LightX2V LoRA at CFG 1 for texture. Replacing the high-noise pass with a heavily distilled checkpoint tends to make motion stiff.
- **Pair the text encoder with the model family.** Qwen Image 2.1 uses `clip_stock` (`qwen3vl_8b_w4a8`); Krea 2 uses `clip` (`qwen3vl_4b_fp8_scaled`); Wan uses `umt5_xxl_int8_convrot`; Z-Image uses `qwen3_4b_z_image_bf16`. A mismatched encoder fails to load or produces wrong output.
- **Keep paired LoRAs consistent.** Wan two-stage routes load `lora_high` and `lora_low` at strength 1.0. Use the high/low pair that belongs to the same checkpoint family (the default LightX2V 4-step pair, or the NVFP4 r64 pair for Lightning).
- **One quantization per slot.** The gateway resolves one filename per config field. There is no automatic fallback if a file is missing — the route is marked unavailable until the file exists or you override the field.

### 2.3 Overriding weight files without touching source

1. Copy the template:

   ```sh
   cp config/models.example.json config/models.local.json
   ```

2. Edit only the fields whose files you actually have. Keys beginning with `_` are ignored comments. Group names and field names must match the template exactly; an unknown group or field throws `INVALID_MODEL_CONFIG` when the gateway starts.
3. Restart the gateway so the merged `MODELS` table reloads.

Example `config/models.local.json` for an 8GB laptop:

```json
{
  "_comment": "Local overrides for an 8GB laptop. Filenames must match files visible to ComfyUI.",
  "qwen21_image": {
    "unet": "qwen_image_2.1_int8_convrot.safetensors",
    "clip_stock": "qwen3vl_8b_w4a8.safetensors",
    "vae": "qwen_image_2.1_vae_bf16.safetensors"
  },
  "krea2_turbo": {
    "unet": "krea2_turbo_fp8_scaled.safetensors",
    "clip": "qwen3vl_4b_fp8_scaled.safetensors",
    "vae": "qwen_image_vae.safetensors"
  },
  "wan22_cinema": {
    "unet_high": "wan2.2_i2v_high_noise_14B_Q5_K_M.gguf",
    "unet_low": "Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-low-nvfp4.safetensors",
    "lora_high": "wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors",
    "lora_low": "Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-low-nvfp4-r64-lora.safetensors",
    "clip": "umt5_xxl_int8_convrot.safetensors",
    "vae": "wan_2.1_vae.safetensors"
  },
  "upscale_image": {
    "dit": "seedvr2_ema_3b-Q4_K_M.gguf",
    "vae": "ema_vae_fp16.safetensors"
  },
  "upscale_video": {
    "dit": "seedvr2_ema_3b-Q4_K_M.gguf",
    "vae": "ema_vae_fp16.safetensors"
  }
}
```

Field notes verified in source:

- `krea2_turbo` uses `clip` for the text encoder (not `encoder`). The top-level validator only accepts `unet`, `clip`, `vae`.
- `upscale_image` is read by the image SeedVR2 graph builder, while `upscale_video` is read by the video upscaler and by readiness checks for `seedvr2_upscale`. **Keep both groups pointed at the same files** or readiness and execution can disagree.
- `upscale_video_fast.model` is the ESRGAN upscaler; the RIFE model name `rife_v4.26.safetensors` is fixed in `server/graphs/builders.mjs`.
- `vosr2_image.bundle` drives readiness and defaults to `VOSR2`; leave it unchanged unless your VOSR node expects another bundle name.
- `STAGEDESK_MODEL_CONFIG` can point to a different JSON file. `COMFYUI_ROOT` (or `<repo>/ComfyUI` in some lookups) is where the gateway expects to find `models/`; `COMFYUI_URL` must point at the running ComfyUI API.

Check readiness after restarting:

```sh
curl http://127.0.0.1:3308/api/models
```

The response contains a `catalog` array with `available` and `missing_weights` per model, and `routes` grouped by tool. An unavailable route only disables itself; other installed routes and the canvas still work.

## 3. Single-GPU serial architecture

### 3.1 The durable queue (`server/aigc.mjs`)

- Jobs live in SQLite (`data/state/assets.sqlite` by default, or `AIGC_DB_FILE`). The scheduler runs every 5 seconds and is also woken immediately when a job is enqueued or finishes.
- Claiming is transactional (`BEGIN IMMEDIATE`). Only **one** GPU job may be active: a row is active if it is `submitting`, `running` or `persisting`, or queued/unknown with a `prompt_id`. No new job is claimed while an active job exists or while ComfyUI reports any running/pending item (`/queue`, checked through `isGpuBusy`).
- Ordering is priority descending, then creation time ascending, then job ID — a priority-aware FIFO. Priorities used internally: normal `0`, pipeline follow-up `50`, shot finish (audio/upscale) `75`, director urgent `90`, QC retry `100`. The API accepts integers `0–200`.
- **Model-family transitions call `/free`.** When entering `generate_video` after a non-video job, or entering `add_video_audio` when there was no previous job or the previous job was `generate_video`, the gateway asks ComfyUI to unload models and free memory (`/free` with `unload_models` and `free_memory`). TTS also frees ComfyUI memory before running its local worker.
- **Crash recovery never blindly resubmits.** Every ComfyUI prompt carries `client_id = aigc-<job_id>`. On restart, a `submitting` job without a `prompt_id` is searched in ComfyUI `/queue` and `/history` by that client ID, and in the job's exact output files. If evidence is found, the job is adopted; if nothing is found after the 5-minute grace window, it fails with `DISPATCH_OUTCOME_UNKNOWN_AFTER_RESTART; no Comfy queue/history/output evidence; never resubmitted`.
- **Targeted cancellation.** Queued local jobs are cancelled atomically. Submitted jobs call the local ComfyUI endpoint `/api/jobs/<prompt_id>/cancel` (which the code expects to interrupt only that prompt or delete it from the pending queue), then confirm the target is gone from `/queue` twice before recording `cancelled`. If the provider does not confirm, the gateway returns `CANCEL_NOT_CONFIRMED` and never falls back to a global interrupt that would kill unrelated work.
- Local media jobs (`generate_speech`, `mux_video_audio`) run through child processes with a 180-second timeout and abort support; they still hold the single GPU slot.

### 3.2 `GpuLeaseManager` (`server/gpu-lease.mjs`)

`GpuLeaseManager` serializes GPU ownership handoffs through a promise chain (`switchLock`):

- `acquireForComfy({ freeComfy })` waits for active managed-LLM requests to drain, stops a managed LLM if one is tracked/detected, calls ComfyUI `/free` best-effort, and records owner `comfy`.
- `acquireForLocalLlm()` refuses with `{ acquired: false, reason: 'GPU_BUSY' }` while ComfyUI or TTS owns the GPU; otherwise it starts the managed LLM on demand, tracks concurrent users, and stops it after an idle timer. The helper `isManagedLocalLlm()` only treats loopback port `8316` as managed.
- `acquireForTts()` waits for active managed-LLM requests to drain, stops a tracked/detected LLM, frees ComfyUI memory best-effort and takes exclusive ownership until `release('tts')`.
- `reconcileStartup()` stops an orphaned managed LLM at boot; `shutdown()` waits for active LLM users before stopping it.

**What the stock gateway wires:** `server/server.mjs` constructs `GpuLeaseManager` with `freeComfy` (calling ComfyUI `/free`) and `isGpuBusy`. It does **not** pass `startLlm` / `stopLlm` / `detectLlmRunning` callbacks, and the default server does not pass `ensureLocalLlm` to the providers or director. In this open-source build, the ComfyUI/TTS handoff, `/free`, and the single-active-job serialization work out of the box; automatic start/stop of a local LLM process is an integration hook that tests demonstrate by injecting a configured `GpuLeaseManager` (see `server/test-core-safety.mjs` and `createGateway({ gpuLease })` in `server/server.mjs`).

**Practical consequence for 8GB laptops:** if you run your own local LLM (for example on port `8316`), do not leave it resident while generating video. Stop it manually, use a cloud director endpoint such as DeepSeek, or wire the GPU lease callbacks in your own deployment.

### 3.3 Why this is steadier than several ComfyUI tabs

Opening multiple tabs or submitting many prompts straight to ComfyUI lets its own queue hold multiple workflows that each try to keep models and latents resident. On 8GB that causes model reload thrashing and OOM. StageDesk instead admits one GPU job at a time, frees memory at model-family transitions, survives a gateway restart without duplicate submissions, and cancels only the specific prompt. Keep the gateway and ComfyUI as the only producers for that GPU; do not mix manual ComfyUI submissions with StageDesk jobs on the same card.

## 4. VRAM optimization and OOM avoidance

### 4.1 Tiled VAE decode

The bundled Wan graphs use ComfyUI's `VAEDecodeTiled` with:

```text
tile_size: 1024, overlap: 64, temporal_size: 256, temporal_overlap: 8
```

SeedVR2 graphs also use tiled encode/decode (`encode_tile_size: 1024`, `decode_tile_size: 768`, overlaps 128 for video), and VOSR2 uses `vae_tile_size: 1024`, `vae_tile_overlap: 32`.

These are graph parameters in `server/graphs/builders.mjs`, **not** fields in `config/models.local.json`. If you maintain a fork or custom ComfyUI workflow and still hit OOM during decode, lowering spatial tiles to `tile_size: 512, overlap: 64` is a common conservative change. Keep `temporal_size: 256` (with a small `temporal_overlap`) rather than shrinking temporal chunks too far; very small temporal tiles are a common cause of flicker between chunks.

### 4.2 Resolution and step ladders

Image sizes are fixed by aspect ratio in `server/stage2-router.mjs`:

| Aspect | Image dimensions |
| --- | --- |
| `1:1` | 1280 × 1280 |
| `3:4` | 960 × 1280 |
| `9:16` | 896 × 1600 |
| `16:9` | 1600 × 896 |

Sampling steps by model: Krea 2 Turbo `8` steps (CFG 1, euler/simple); Qwen Image 2.1 `fast` 12 / `standard` 16 / `hd` 20 (CFG 1, euler/simple); Z-Image Turbo `8`; FLUX.2 Klein `4` steps standard, with edit quality scaling to `3` fast / `6` hd (Flux2Scheduler).

Video sizes and steps:

| Setting | 360p | 480p | 720p |
| --- | --- | --- | --- |
| `16:9` | 608 × 352 | 864 × 480 | 1280 × 720 |
| `9:16` | 352 × 608 | 480 × 864 | 720 × 1280 |
| `1:1` | 464 × 464 | 640 × 640 | 960 × 960 |
| `3:4` | 416 × 544 | 576 × 768 | 816 × 1088 |

- Wan routes run at 16 fps with supported durations `3.5`, `5` or `7` seconds (frame counts are `4n + 1`).
- `wan22_cinema_i2v`: standard `12` steps (4 high-noise + 8 low-noise) or HD `16` steps (6 high + 10 low); fast mode `6` steps. `wan22_fun_control`: `8` steps (3 high + 5 low) or `6` fast. `wan22_fun_camera`: `8` steps (3 high + 5 low) or `6` fast. `wan22_s2v`: `6` steps or `4` fast, frame count derived from the dialogue audio.
- On 8GB, start with **480p**, a **3.5–5 second** shot, standard quality and one job at a time. Use 720p only after confirming headroom with your exact checker and driver; otherwise generate 480p and upscale 2×.

### 4.3 LoRA-based acceleration

- The Wan two-stage weights already include the LightX2V 4-step LoRA pair. In standard (non-fast) hybrid mode, only the low-noise pass loads its LoRA; the high-noise pass stays undistilled with CFG 3.5 for dynamics. Fast mode loads both LoRAs and forces CFG 1.
- User-installed LoRAs are currently wired only into Krea 2 Turbo and Qwen Image 2.1 image/edit graphs, and only one LoRA can be active per request. Using a small LoRA on an image model is cheaper than replacing a full checkpoint with a larger base; see the [Custom LoRA Guide](CUSTOM-LORA-GUIDE.md).
- Avoid stacking extra LoRAs on 8GB video pipelines: besides not being injected into Wan graphs, each extra adapter adds memory pressure.

### 4.4 OOM troubleshooting checklist

1. **Check readiness first.** Open the workbench or call `GET /api/models`; inspect `missing_weights`. A misnamed file is an availability problem, not an OOM.
2. **Read the ComfyUI log** for which loader or sampler allocated last. OOM during decode points to VAE tiling; OOM during sampling points to model size or resolution.
3. **Lower one variable at a time:** resolution (480p → 360p), duration (7s → 5s → 3.5s), quality (hd → standard), or batch count (8 → 1).
4. **Switch the heaviest weight to a smaller quant** by editing `config/models.local.json` (for example high-noise Q5_K_M → Q4_K_M) and restarting the gateway. Confirm the file actually exists in ComfyUI first.
5. **Keep the VAE FP16/BF16** and avoid loading two copies of a model. Do not run a second ComfyUI process or manual prompts during StageDesk generation.
6. **Free unrelated GPU users:** browsers with hardware acceleration, games, other AI tools, and a resident local LLM. Remember the stock gateway does not stop an external LLM process for you.
7. **Check attention backend / ComfyUI flags.** The Wan cinema builder notes it relies on ComfyUI's global `--use-sage-attention` option without forcing an INT8 override; other flags such as low-VRAM modes change speed and memory and should be measured on your own machine.
8. **Restart ComfyUI and the gateway** after changing weight overrides or node packs. `config/models.local.json` is read when the gateway starts.
9. **Split the workflow:** generate a 480p result first, then run Nomos 2× or SeedVR2 as a separate queued job. Upscaling is serialized behind the generation job, never concurrent with it.

## 5. Verified boundaries

- The repository's `npm run verify` covers unit/integration tests, typecheck and build; it does not run model inference or measure VRAM.
- Every environment variable, config key, port and weight slot in this playbook exists in the source files linked above. Values such as `tile_size: 512` are explicitly marked as manual graph edits, not shipped settings.
- Local TTS requires `server/scripts/qwen_tts_worker.py` and a Python environment that are not bundled; audio/video muxing requires FFmpeg via `FFMPEG_PATH` or `PATH`.
