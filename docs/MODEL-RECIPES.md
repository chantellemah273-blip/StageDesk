# Model Recipes & Director Setup

[简体中文](MODEL-RECIPES.zh.md) · [Back to Home](../README.md) · [8GB Playbook](8GB-VRAM-PLAYBOOK.md) · [Custom LoRA Guide](CUSTOM-LORA-GUIDE.md)

StageDesk does not ship ComfyUI, model weights or LoRA files. This guide lists what each model route expects inside ComfyUI, how the gateway decides a route is available, and how to connect the AI director to an OpenAI-compatible endpoint.

Everything in this guide can be installed **à la carte**. A missing node pack or weight file marks only that pipeline unavailable (`missing_weights` in `GET /api/models`); other installed pipelines and the canvas keep working.

## 1. ComfyUI preparation

1. Install [ComfyUI](https://github.com/comfyanonymous/ComfyUI) yourself and start it, normally at `http://127.0.0.1:8188`. Change `COMFYUI_URL` if it listens elsewhere, and set `COMFYUI_ROOT` to its install root if you want `npm run lora:install` to copy weights or use default model-path lookups.
2. Install the bundled StageDesk custom nodes:

   ```sh
   cp -r comfy-node/ComfyUI-StageDesk-Tools <path-to-ComfyUI>/custom_nodes/ComfyUI-StageDesk-Tools
   ```

   Restart ComfyUI. The node pack imports `comfy_extras.nodes_camera_trajectory` and `comfy_extras.nodes_wan`, so it needs a reasonably recent ComfyUI; on an older build the imports fail and the nodes will not appear.
3. Download weights from official or otherwise lawful sources and place them where ComfyUI expects them (see the slot table in §2). If your file names differ from the defaults, override them in `config/models.local.json` (see the [8GB Playbook](8GB-VRAM-PLAYBOOK.md#23-overriding-weight-files-without-touching-source)).
4. Optionally install the third-party node packs listed below that correspond to the pipelines you want. Restart ComfyUI, then open the workbench or call `GET /api/models` to see what loaded.

### 1.1 Bundled custom nodes (`comfy-node/ComfyUI-StageDesk-Tools`)

Category: `StageDesk/Wan`.

| Node class | Display name | Purpose |
| --- | --- | --- |
| `Stage3DCameraEmbedding` | Stage3D Camera Embedding | Converts a StageDesk 3D stage camera JSON (`from`, `to`, `lookAtFrom`, `lookAtTo`, `fov`/`fovTo`, `preset`, `speed`) into Wan camera embeddings for `width` × `height` × `length` (`length = 4n + 1`), with orbit presets interpolating azimuth and radius. |
| `WanSequentialCFGPatch` | Wan Sequential CFG Patch (8GB Safe) | Patches ComfyUI conditional evaluation so positive and negative batches are computed one at a time instead of simultaneously, lowering peak VRAM. |
| `Wan22FunControlStartImageToVideo` | Wan 2.2 Fun Control (First/Last Frames) | Wraps Wan 2.2 Fun Control conditioning with optional start image, end image, single reference image and control video, supporting locked first/last frames. |
| `WanCameraFirstLastToVideo` | Wan Camera First/Last Frame to Video | Extends camera conditioning with both start and end frames. |
| `Wan22MotionImageToVideo` | Wan 2.2 Motion Image to Video (PainterI2V) | Applies a motion-amplitude scaling to the Wan image-to-video conditioning. |
| `Wan22CinemaSamplerAdvanced` | Wan 2.2 Cinema KSampler (Explicit Sigmas) | `KSamplerAdvanced` variant that accepts explicit sigmas (used for the 16-step 6-high / 10-low cinema schedule with a pinned handoff sigma of `0.893`). |
| `WanStageMemoryUnload` | Wan Stage Memory Unload (32GB Safe) | Calls `unload_all_models()`, garbage collection and `soft_empty_cache()` between stages (before sampling, between high/low passes, before VAE decode). |

### 1.2 Third-party and core ComfyUI nodes by capability

Install only the packs you need. Exact repository names change over time; check ComfyUI startup logs and `GET /api/models` for what is missing. The node **class names** below are the ones StageDesk graphs actually submit:

| Capability | ComfyUI node classes used |
| --- | --- |
| Core loading/sampling folders | `UNETLoader`, `CLIPLoader`, `VAELoader`, `LoraLoaderModelOnly`, `LoadImage`, `LoadImageMask`, `KSampler`, `KSamplerAdvanced`, `VAEDecode`, `VAEDecodeTiled`, `VAEEncode`, `VAEEncodeForInpaint`, `ImageScale`, `ImageScaleToTotalPixels`, `ImageCompositeMasked`, `ImageToMask`, `MaskToImage`, `SaveImage`, `SaveVideo`, `CreateVideo`, `LoadAudio`, `CLIPTextEncode`, `ConditioningZeroOut`, `CFGGuider`, `BasicGuider`, `BasicScheduler`, `RandomNoise`, `KSamplerSelect`, `SamplerCustomAdvanced`. |
| GGUF checkpoints | `UnetLoaderGGUF` (ComfyUI-GGUF). Any Wan weight ending in `.gguf` is routed here automatically. |
| Video helpers | `VHS_LoadVideo`, `VHS_VideoInfoLoaded`, `VHS_VideoCombine` (VideoHelperSuite). |
| SeedVR2 upscaling | `SeedVR2LoadDiTModel`, `SeedVR2LoadVAEModel`, `SeedVR2VideoUpscaler`. |
| VOSR 2.0 upscaling | `VOSR2ModelLoader`, `VOSR2Upscale`. |
| Fast video upscale / interpolation | `UpscaleModelLoader`, `ImageUpscaleWithModel`, `FrameInterpolationModelLoader`, `FrameInterpolate` (model `rife_v4.26.safetensors`). |
| Qwen Image 2.1 | `TextEncodeQwenImage21`, `QwenImage21Cache`, `EmptyLatentImage`; `CLIPLoader` must support `type: "qwen_image"`. |
| Krea 2 Turbo | `CLIPLoader` must support `type: "krea2"`, `EmptyLatentImage`. |
| FLUX.2 Klein 4B | `EmptyFlux2LatentImage`, `Flux2Scheduler`, `ReferenceLatent`, plus `SamplerCustomAdvanced` / `CFGGuider`. |
| Z-Image Turbo | `EmptySD3LatentImage`, `ModelSamplingAuraFlow`; `CLIPLoader` type `"lumina2"` (device `"cpu"`). |
| Wan 2.2 core | `WanImageToVideo`, `WanSoundImageToVideo`, `ModelSamplingSD3`, `ModelAttentionBackend`, `AudioEncoderLoader`, `AudioEncoderEncode`, `ManualSigmas`; text encoder type `"wan"`. |
| Wan 2.2 camera | `WanCameraImageToVideo`, plus StageDesk's `Stage3DCameraEmbedding` / `WanCameraFirstLastToVideo` and ComfyUI's `WanCameraEmbedding` when a built-in preset name is used. |
| Wan 2.2 Fun Control | ComfyUI's `Wan22FunControlToVideo` and StageDesk's `Wan22FunControlStartImageToVideo`. |
| MiniMax H3 (experimental) | `MiniMaxH3ImageToVideo`, `MiniMaxH3SigmaShift`, `SpectrumApplyMiniMaxH3`, `ClipProjApply`. |
| MMAudio 44 kHz | `MMAudioModelLoader`, `MMAudioFeatureUtilsLoader`, `MMAudioSampler`. |

## 2. Pipeline-to-slot reference

All model overrides go in `config/models.local.json` (or `STAGEDESK_MODEL_CONFIG`). Group and field names are validated strictly; an unknown key prevents the gateway from starting. `_comment` keys are ignored. Default filenames below come from `server/models/registry.mjs` and `config/models.example.json`.

### 2.1 Image generation and editing

| Model ID | Pipeline ID | Config group → fields | Default weights | Notes |
| --- | --- | --- | --- | --- |
| `krea2_turbo` (hidden from picker, still selectable through API/history) | `krea` | `krea2_turbo` → `unet`, `clip`, `vae` | `krea2_turbo_fp8_scaled.safetensors`, `qwen3vl_4b_fp8_scaled.safetensors`, `qwen_image_vae.safetensors` | 8 steps, CFG 1, euler/simple. Supports one user LoRA. No reference images. |
| `qwen21_stock_t2i` | `qwen21_t2i` | `qwen21_image` → `unet`, `clip_stock`, `vae` | `qwen_image_2.1_int8_convrot.safetensors`, `qwen3vl_8b_w4a8.safetensors`, `qwen_image_2.1_vae_bf16.safetensors` | 12 / 16 / 20 steps for fast / standard / hd, CFG 1. Up to 6 reference images via `TextEncodeQwenImage21` + `QwenImage21Cache`. Supports one user LoRA. |
| `z_image_turbo` (Beta) | `z_image` | `generate_image` → `unet`, `clip`, `vae` | `z_image_turbo_nvfp4.safetensors`, `qwen3_4b_z_image_bf16.safetensors`, `ae.safetensors` | 8 steps, CFG 1, `res_multistep`/simple, `ModelSamplingAuraFlow` shift 3. No LoRA. |
| `qwen21_stock_edit` | `qwen21_edit` | `qwen21_image` → `unet`, `clip_stock`, `vae` | Same as Qwen 2.1 T2I | 12 / 16 / 20 steps. Source image scaled to requested dimensions, then conditioned with `TextEncodeQwenImage21`. Supports one user LoRA. |
| `flux_klein_4b` (Beta) | `klein_edit` or `klein_mask_edit` | `edit_image` → `unet`, `clip_stock`, `vae` | `flux-2-klein-4b-fp8.safetensors`, `qwen_3_4b.safetensors`, `flux2-vae.safetensors` | Whole-image or masked inpainting (`ImageScaleToTotalPixels` at 1 MP, `VAEEncodeForInpaint` with `grow_mask_by: 6`, `ImageCompositeMasked`). Steps scale with quality (fast 3 / standard 4 / hd 6). No user LoRA wiring. |

### 2.2 Video, camera and lip-sync

| Model ID | Pipeline ID | Config group → fields | Default weights | Notes |
| --- | --- | --- | --- | --- |
| `wan22_cinema_i2v` (default video) | `wan22_cinema` | `wan22_cinema` → `unet_high`, `unet_low`, `lora_high`, `lora_low`, `clip`, `vae` | `wan2.2_i2v_high_noise_14B_Q5_K_M.gguf`, `Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-low-nvfp4.safetensors`, `wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors`, `Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-low-nvfp4-r64-lora.safetensors`, `umt5_xxl_int8_convrot.safetensors`, `wan_2.1_vae.safetensors` | Two-stage 16 fps hybrid. Standard 12 steps = 4 high-noise (undistilled, CFG 3.5, no high LoRA) + 8 low-noise (LightX2V, CFG 1). HD 16 steps = 6 + 10 and switches to `Wan22CinemaSamplerAdvanced` + `ManualSigmas` (`handoffSigma 0.893`). Fast 6 steps loads both LoRAs at CFG 1. Motion amplitude > 1.0 selects `Wan22MotionImageToVideo`. |
| `wan22_fun_control` | `wan22_fun_control` | `wan22_fun_control` → same fields as above | `Wan2.2-Fun-A14B-Control_HighNoise-Q4_K_M.gguf`, `...LowNoise-Q4_K_M.gguf`, LightX2V high/low LoRAs, `umt5_xxl_int8_convrot.safetensors`, `wan_2.1_vae.safetensors` | Requires a control video asset (for example a 3D stage OpenPose or depth bake). Optional first frame, end frame and single appearance reference image. 8 steps (3 high + 5 low) or 6 fast. 3.5 / 5 / 7 seconds. |
| `wan22_fun_camera` | `wan22_fun_camera` | `wan22_fun_camera` → same fields | `wan2.2_fun_camera_high_noise_14B_fp8_scaled.safetensors`, `...low_noise...fp8_scaled.safetensors`, LightX2V high/low LoRAs, UMT5 INT8, Wan 2.1 VAE | Requires a first frame and either `camera_spec` (StageDesk stage trajectory → `Stage3DCameraEmbedding`) or a camera preset name (`WanCameraEmbedding`; built-ins like `Static`, `Pan Left`, `Zoom In`, plus stage3d preset names). Optional end frame switches to `WanCameraFirstLastToVideo`. 8 steps (3 + 5) or 6 fast. 3.5 / 5 / 7 seconds. |
| `wan22_s2v` | `wan22_s2v` | `wan22_s2v` → `unet`, `lora_fast`, `audio_encoder`, `clip`, `vae` | `wan2.2_s2v_14B_fp8_scaled.safetensors`, `wan2.2_t2v_lightx2v_4steps_lora_v1.1_low_noise.safetensors`, `wav2vec2_large_english_fp16.safetensors`, `umt5_xxl_int8_convrot.safetensors`, `wan_2.1_vae.safetensors` | Requires a first-frame image and a speech audio asset. 16 fps; frame length is derived from the audio duration (clamped 33–113 frames, `4n + 1`). 6 steps or 4 fast. Output is muxed with the source audio through `VHS_VideoCombine`. |
| `wan22_i2v_lightning` (hidden legacy) | `wan22_i2v` | `wan22_video` → `unet_high`, `unet_low`, `lora_high`, `lora_low`, `clip`, `vae` | `Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-high-nvfp4.safetensors`, `...low-nvfp4.safetensors`, matching NVFP4 r64 LoRAs, UMT5 INT8, Wan 2.1 VAE | 4 steps, CFG 1. Uses `ModelAttentionBackend` with `comfy kitchen attention`. Kept for historical jobs and advanced use. |
| `minimax_h3_standard` (hidden Beta) | `minimax_h3_video` | `generate_video` → `unet`, `clip_stock`, `vae`, `projection` | `minimax_h3_fl2va_pruned_w4a8_mixed.safetensors`, `qwen3vl_4b_int8_convrot.safetensors`, `minimax_h3_video_vae_int8_convrot.safetensors`, `mmh3-4b-ClipProj-v3-mlp.safetensors` | Experimental. Requires `MiniMaxH3ImageToVideo`, `MiniMaxH3SigmaShift`, `SpectrumApplyMiniMaxH3`, `ClipProjApply`. 9 steps. |

### 2.3 Upscaling

| Model ID | Pipeline ID | Config group → fields | Default weights | Notes |
| --- | --- | --- | --- | --- |
| `vosr2_image` | `vosr2_image` | `vosr2_image` → `bundle` | `VOSR2` | 2× or 4× image upscale via `VOSR2ModelLoader` / `VOSR2Upscale`. The graph uses `VOSR2Upscale` with `color_alignment: wavelet`, `tile_size: 0`, `tile_overlap: 32`, `vae_tile_size: 1024`, `vae_tile_overlap: 32`. Leave `bundle` at `VOSR2`. |
| `seedvr2_upscale` | `seedvr2_video` (image and video) | `upscale_image` / `upscale_video` → `dit`, `vae` | `seedvr2_ema_3b-Q4_K_M.gguf`, `ema_vae_fp16.safetensors` | DiT offloads with `blocks_to_swap: 32`, `swap_io_components: true`, CPU offload. Image target 1024 (2×) or 2048 (4×); video target 720 (2×) or 1440 (4×), batch 5, `temporal_overlap: 0`. Keep both config groups aligned. |
| `nomos2x_video` | `nomos2x_video` | `upscale_video_fast` → `model` | `2xNomosUni_esrgan_multijpg.safetensors` | Fast per-frame GPU upscale via `UpscaleModelLoader` + `ImageUpscaleWithModel`. 4× applies the model twice. Optional RIFE frame interpolation (`FrameInterpolationModelLoader` + `FrameInterpolate`, model `rife_v4.26.safetensors`, fixed in source) raises output fps. |

### 2.4 Audio and speech

| Model ID / tool | Pipeline ID | Config group → fields | Default weights | Notes |
| --- | --- | --- | --- | --- |
| `mmaudio_v2a` | `mmaudio_v2a` | `video_audio` → `model`, `vae`, `synchformer`, `clip` | `mmaudio_large_44k_v2_fp16.safetensors`, `mmaudio_vae_44k_fp16.safetensors`, `mmaudio_synchformer_fp16.safetensors`, `apple_DFN5B-CLIP-ViT-H-14-384_fp16.safetensors` | Adds synchronized sound effects/ambience to a video. 44.1 kHz, 25 steps, CFG 4.5. Prompts should be in English. Uses `MMAudioModelLoader`, `MMAudioFeatureUtilsLoader`, `MMAudioSampler`, `VHS_LoadVideo`, `VHS_VideoCombine`. |
| `qwen3_tts` | `qwen3_tts` | `qwen3_tts` → `voice_design_dir`, `voice_clone_dir`, `models_subdir` | `Qwen3-TTS-12Hz-1.7B-VoiceDesign`, `Qwen3-TTS-12Hz-1.7B-Base`, `qwen_tts` | **Local worker script is not bundled.** See §2.5. |
| `video_audio_mux` | `video_audio_mux` | none | FFmpeg | Local FFmpeg job (`mux_video_audio`): copies the video stream, mixes the speech track with optional ambience video audio (`ambience_volume_db` default `-14`), encodes AAC 192 kbps with `+faststart`. Requires `FFMPEG_PATH` or `ffmpeg` on `PATH`; requires the ambience video to actually contain an audio stream if supplied. |

### 2.5 Qwen3-TTS local worker boundary

`generate_speech` does not call ComfyUI. It spawns:

```text
<QWEN_TTS_PYTHON> server/scripts/qwen_tts_worker.py --request <request.json>
```

- `QWEN_TTS_PYTHON` defaults to `<COMFYUI_ROOT or repo>/QwenTTS.venv/Scripts/python.exe` (Windows venv layout). On Linux/macOS set it explicitly.
- **`server/scripts/qwen_tts_worker.py` and the Python virtual environment are not included in this repository.** Without them, the readiness check reports `runtime:QwenTTS.venv/Scripts/python.exe` (or the model files under `models/qwen_tts/<voice_design_dir|voice_clone_dir>/model.safetensors`) as missing and Qwen3-TTS is unavailable.
- The worker contract expected by `server/local-media-jobs.mjs`: read the JSON request (`mode` `voice_design` or `voice_clone`, `model_dir`, `text`, `language`, `instruct`, `ref_audio_path`, `ref_text`, `output_path`) and print a final JSON line `{ "ok": true, "output_path": "<same path>", "sample_rate": 24000, "duration_sec": <positive number> }`. Output must be 24 kHz audio.

## 3. Readiness checks

`GET /api/models` (also shown in the workbench) calls ComfyUI `GET /object_info` and evaluates every catalog entry in `server/models/registry.mjs`:

- Weight names are checked against the loader options returned by ComfyUI: `UNETLoader`, `UnetLoaderGGUF`, `LoraLoaderModelOnly`, `CLIPLoader`, `VAELoader`, `UpscaleModelLoader`, `SeedVR2LoadDiTModel`, `SeedVR2LoadVAEModel`, `ClipProjApply`, `MMAudioModelLoader`, `AudioEncoderLoader`.
- Required node classes are checked by presence in `/object_info`. Missing ones appear in `missing_weights` as `node:<ClassName>`.
- `mux_video_audio` requires FFmpeg (`FFMPEG_PATH` or `ffmpeg` on `PATH`); `qwen3_tts` requires the Python executable and both `model.safetensors` files; `vosr2_image` requires the `bundle` name and `VOSR2ModelLoader`.
- If ComfyUI is unreachable, `/api/models` returns `COMFY_UNAVAILABLE` together with a catalog computed from empty ComfyUI info (everything missing). The workbench remains usable.
- When you change a file name, install a node pack, or download a weight, restart ComfyUI or the gateway as appropriate and re-check `/api/models`.

## 4. AI director (OpenAI-compatible API)

### 4.1 Where configuration lives

The canvas director is configured from the canvas director drawer (**模型连接 / Model connection**: API Key, Base URL, save/test buttons; plus model profile, reasoning effort, auto execute, autopilot mode, vision auto caption and active style skill). The same settings are available over HTTP:

| Endpoint | Purpose |
| --- | --- |
| `GET /api/canvas-agent/config` | Public config: masked key flag, base URL, model, reasoning effort, auto-execute, autopilot, vision caption, style skills and available model profiles. |
| `PUT /api/canvas-agent/config` | Update allowed fields: `base_url`, `model`, `reasoning_effort`, `auto_execute`, `autopilot_mode`, `vision_auto_caption`, `api_key`, `active_style_skill`. Changing the base URL origin clears the saved API key. |
| `POST /api/canvas-agent/test` | Sends a tiny test request (“请只回复 OK。”) with a 15-second timeout and 64-token budget. |
| `POST /api/canvases/<id>/agent/dispatch` | Dispatch a task (Server-Sent Events; see [CrewDesk Integration](CREWDESK-INTEGRATION.md#3-stagedesk-endpoints-behind-that-contract)). |

Settings are persisted in `data/state/canvas-agent-config.json` (API key in plaintext). Environment defaults are read at startup: `DIRECTOR_BASE_URL` (default `https://api.deepseek.com/v1`), `DIRECTOR_MODEL` (default `deepseek-flash`), `DIRECTOR_API_KEY` (fallback when no key is saved in the UI; if the base URL origin equals the default DeepSeek origin, `DEEPSEEK_API_KEY` is also accepted as a fallback). `npm start`, `npm run dev`, `npm run lora:*`, the remote proxy and both `.cmd` launchers automatically read the root `.env` if present. Shell values win, even empty strings. Set `STAGEDESK_SKIP_DOTENV=1` in the shell to skip automatic loading. Explicit `node --env-file=.env` still works.

### 4.2 Supported director profiles

The UI and validator accept exactly two model profile IDs (`MODELS` in `server/canvas-agent/config-store.mjs`):

| Profile ID | Label | Vision | Reasoning efforts | Endpoint and model actually sent |
| --- | --- | --- | --- | --- |
| `deepseek-flash` | DeepSeek-V4.1-Flash | Yes | `none`, `low`, `high`, `max` | POSTs to `<base_url>/chat/completions` with `model: "deepseek-flash"`, `Authorization: Bearer <api_key>`, `reasoning_effort` and `thinking` flags, and `temperature: 0.3` when effort is `none`. Default base URL `https://api.deepseek.com/v1`. |
| `local-qwen` | 本地 Qwen3.6 | No | `none` only | POSTs to `<QWEN_BASE_URL>/chat/completions` (default `http://127.0.0.1:8316/v1`) with `model: <QWEN_MODEL>` (default `qwen3.6`), **no Authorization header**, `temperature: 0.3`, `chat_template_kwargs: { enable_thinking: false }`. |

Base URL rules for the saved director config: `https://` is allowed for any host; `http://` is allowed only for `localhost`, `127.0.0.1` and `[::1]`; credentials, query strings, hashes and non-http(s) schemes are rejected. Requests use `redirect: "error"` and timeouts of 180 seconds with reasoning enabled (90 seconds for `none`).

Both profiles are called with tool schemas (`emit_canvas_plan`, `search_canvas_nodes`, `inspect_nodes`, etc.), so a local model must support OpenAI-style function/tool calling to drive the canvas reliably.

### 4.3 DeepSeek setup

1. Choose profile `deepseek-flash`, keep Base URL `https://api.deepseek.com/v1` (or your compatible relay), and paste your API key in the connection panel (or set `DIRECTOR_API_KEY` / `DEEPSEEK_API_KEY`).
2. Save and press **Test connection** (`POST /api/canvas-agent/test`).
3. Pick reasoning effort. Vision QC skips when no API key is configured or the profile is `local-qwen`; automatic captioning requires `vision_auto_caption` and an API key. Both send requests to the configured base URL/key with model ID `deepseek-flash`.

### 4.4 Local OpenAI-compatible servers (Ollama, llama.cpp, vLLM, LM Studio)

Set `QWEN_BASE_URL` and `QWEN_MODEL` in the environment (or the root `.env`), restart the gateway, then select the `local-qwen` profile in the director connection panel. The `local-qwen` profile sends no API key, so the server must accept unauthenticated local requests.

| Server | Typical OpenAI-compatible base URL | Set `QWEN_MODEL` to | Notes |
| --- | --- | --- | --- |
| Ollama | `http://127.0.0.1:11434/v1` | The tag shown by Ollama / `GET /v1/models` (for example the model you pulled). | Enable/use a model with tool calling for director plans. |
| llama.cpp (`llama-server`) | `http://127.0.0.1:8080/v1` | The model name reported by `/v1/models` (or any value your server accepts). | Start the server with an OpenAI-compatible chat endpoint; default port depends on your launch flags. |
| vLLM (OpenAI server) | `http://127.0.0.1:8000/v1` | The served model ID returned by `/v1/models`. | Use `--enable-auto-tool-choice` and a tool-call parser for your model if tool calling is not enabled by default. |
| LM Studio | `http://127.0.0.1:1234/v1` | The loaded model identifier shown in LM Studio. | Load a tool-capable chat model and start the local server. |

Notes:

- Ports in the table are the common defaults of each project; always confirm against that server's `/v1/models` endpoint and its own documentation. Any loopback HTTP or remote URL that your server exposes can be used as `QWEN_BASE_URL`.
- `QWEN_PROVIDER_MODE` controls the separate workbench chat provider (`qwen` in `GET /api/providers`): `auto` (default), `mock`, `offline` or `not_ready`. `LOCAL_LLM_HEALTH_TIMEOUT_MS` defaults to 8000 ms.
- The local `qwen` provider and video prompt planner also use `QWEN_BASE_URL` / `QWEN_MODEL`. `POST /api/video-chain/plan-prompts` tries the endpoint for up to 7 seconds and falls back to deterministic prompt splitting when the LLM is busy or unavailable.
- On an 8GB laptop, do not keep a local LLM resident while video generation runs. The default gateway's GPU lease does not start or stop an external LLM process for you (see the [8GB Playbook](8GB-VRAM-PLAYBOOK.md#32-gpuleasemanager-servergpu-leasemjs)).

### 4.5 OpenAI and other authenticated remote endpoints

Direct use of the official OpenAI API is **not supported out of the box in v0.1**, for two verified reasons:

- The `deepseek-flash` profile always sends the model ID `deepseek-flash`, which official OpenAI endpoints reject.
- The `local-qwen` profile sends no `Authorization` header and disables vision, so it cannot authenticate to OpenAI or another remote endpoint that requires a Bearer token.

Practical options:

1. **Put a local OpenAI-compatible gateway/proxy in front** (for example a LiteLLM-style proxy) that injects the provider's `Authorization` header and maps whatever model name your local endpoint receives to your chosen model. Point `QWEN_BASE_URL` at that local proxy and set `QWEN_MODEL` to the model ID you want the proxy to expose; select `local-qwen` in the director.
2. **Use an OpenAI-compatible relay that accepts the model ID `deepseek-flash`** with an API key: keep the `deepseek-flash` profile and set Base URL to the relay's HTTPS `/v1` address. Vision works only if that relay serves the `deepseek-flash` vision model for caption/QC calls.
3. **Extend the source**: add another profile to `MODELS` in `server/canvas-agent/config-store.mjs`, allow its model ID in `requestBody()` in `server/canvas-agent/deepseek-client.mjs`, and handle auth headers there; then rerun `npm run verify`. This is a code change and is not covered by the shipped tests for those providers.

## 5. Verified boundaries

- All env variable names, endpoints, node class names, config groups/fields and default file names in this guide were checked against `server/models/registry.mjs`, `server/graphs/builders.mjs`, `server/canvas-agent/config-store.mjs`, `server/canvas-agent/deepseek-client.mjs`, `server/canvas-agent/router.mjs`, `server/canvas-agent/vision-qc.mjs`, `server/canvas-agent/vision-captioner.mjs`, `server/local-media-jobs.mjs` and `comfy-node/ComfyUI-StageDesk-Tools/__init__.py`.
- `npm run verify` does not run ComfyUI, download weights or call any LLM provider; readiness shown at runtime is the source of truth for your installation.
- The Qwen3-TTS worker script is not bundled, FFmpeg/ffprobe are external, and direct authenticated OpenAI access requires a proxy or source change as described in §4.5.
