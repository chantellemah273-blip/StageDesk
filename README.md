# StageDesk

English | [简体中文](README.zh.md) · [Guides](#guides) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

![StageDesk infinite canvas showing Rooftop Cinema](docs/media/hero.png)

> Rooftop movie night. Two empty chairs. A late arrival. The lights come on as the camera pushes toward the screen.

**Paste the script into the AI Director, turn on Autopilot and press Send.** The director breaks the scene into assets and shots and queues work in dependency order. With a vision model configured, it can check frames and retry a shot. FFmpeg joins completed shots with straight cuts.

Try the camera move on the **3D blocking stage**. Follow a shot back to its references on the **infinite canvas**, rerun one take, or pick up the same board on an iPad or phone.

![20-second demo of script input, a depth pass and mobile review](docs/media/tour.gif)

[Watch in HD · 20s](docs/media/tour.mp4) · [RTX 5060 laptop · 8 GB playbook](docs/8GB-VRAM-PLAYBOOK.md) · [Mobile setup](docs/MOBILE-IPAD-REMOTE.md) · [Quick start](#quick-start)

The demo uses the actual UI, a prepared board, simulated device sizes and pre-rendered footage. It shows no live inference or VRAM benchmark. Autopilot production requires a configured director, ComfyUI, matching nodes and weights, and live generation enabled. Model size and resolution determine what fits in 8 GB.

## Core advantages

### 1. Infinite Canvas & Multi-Mode Creation

- Node types for `image`, `video`, `audio`, `batch_hub` and `stage3d`, with reference, control-video and audio-track edges, plus permanent short ref codes such as `I01`, `V01`, `A01`, `B01`, `S01`.
- Multi-mode creation: text-to-image, edit and local inpainting with a mask editor, image-to-video, first/last-frame continuity, speech, lip-sync and ambience.
- Batch draws (`count` 1, 4 or 8 from the UI; 1–8 through `POST /api/jobs`), image-reference slots (up to 6 for Qwen Image 2.1), style packs and prompt presets.
- Timeline editor with trim, split, reorder and FFmpeg export, plus local hard-cut concatenation and last-frame extraction.
- Asset library, per-asset derivation lineage (`/api/assets/:asset_id/lineage`) and guarded project cleanup.

### 2. AI Director & 3D Blocking Stage

- An OpenAI-compatible director sits behind the canvas: send a task, and it reads the canvas, inspects parameters or preview frames, plans actions, and applies them atomically.
- Plan validator with revision checks, reference-code resolution, dependency ordering, cascading reruns, project memory and an append-only journal.
- Vision QA loop: optional automatic captions, image QC with retry/repair, and an Autopilot showrunner mode for multi-shot shorts.
- A browser Three.js (WebGL2) 3D white-model stage with scenes, actor poses, props, camera presets and trajectories. The server can bake a PNG composition preview plus a COCO-18 OpenPose or grayscale depth control video on CPU, and the `Stage3DCameraEmbedding` ComfyUI node feeds the same camera motion into Wan 2.2 Control-Camera.

### 3. 8GB VRAM Laptop Practicality & Seamless iPad/Mobile UX

- A durable SQLite-backed single-GPU FIFO scheduler: one active GPU job at a time, priority-aware ordering, targeted cancellation, `/free` on model-family transitions and crash recovery that recovers by ComfyUI `client_id` instead of resubmitting work.
- `GpuLeaseManager` serializes GPU ownership handoffs between ComfyUI, local TTS and a managed local LLM (see the [8GB playbook](docs/8GB-VRAM-PLAYBOOK.md) for what the stock gateway wires by default).
- Quantized defaults and per-slot weight overrides through `config/models.local.json`, so GGUF / FP8 / INT8 / W4A8 / NVFP4 files can be swapped in without editing source code.
- One responsive UI for desktop and phone/iPad: pointer and pinch handling on the canvas, page pinch-zoom guard for iPad Safari, installable PWA shell, safe-area insets, platform-aware save/share and a hardened optional remote proxy.

### 4. Bring Your Own Models & LoRAs

- The built-in LoRA registry is intentionally empty. Style, character, lighting and quality extensions belong to you.
- `config/loras.local.json` (or `STAGEDESK_LORA_CONFIG`) plus `npm run lora:inspect`, `npm run lora:install`, `npm run lora:list` and `npm run lora:verify` validate `.safetensors` headers, compute SHA-256 fingerprints, copy weights into ComfyUI and never touch source code.
- `config/models.local.json` (or `STAGEDESK_MODEL_CONFIG`) overrides weight file names for every model group.

Set `COMFYUI_ROOT` and supply a compatible Qwen LoRA. Inspect it before installation.

```sh
npm run lora:inspect -- ./ink.safetensors --base qwen21
npm run lora:install -- ./ink.safetensors --base qwen21 --id ink --name Ink
```

## 8 GB VRAM Default Quantization Mix & Custom Nodes

| Task | Default recipe |
| --- | --- |
| Images and edits | Qwen Image 2.1 (up to six references) uses an INT8 ConvRot DiT, `qwen3vl_8b_w4a8` and a BF16 VAE. Krea 2 Turbo uses scaled FP8 in eight steps, Z-Image Turbo uses NVFP4 and FLUX.2 Klein 4B uses FP8 for masked edits. |
| `wan22_cinema_i2v` | For motion and lighting, four undistilled high-noise steps with `wan2.2_i2v_high_noise_14B_Q5_K_M.gguf` at CFG 3.5. For texture, eight low-noise steps with distilled `Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-low-nvfp4` and its r64 LoRA at CFG 1. Shared `umt5_xxl_int8_convrot` and `wan_2.1_vae`. Fast mode also loads the high-noise LightX2V 4-step LoRA. |
| Control, camera and speech | Wan 2.2 Fun Control uses two `Q4_K_M.gguf` weights. Fun Camera and S2V use scaled FP8. |
| Finishing | SeedVR2 3B `Q4_K_M.gguf` with CPU offload (`blocks_to_swap: 32`), Nomos 2×, RIFE 4.26 and MMAudio 44.1 kHz. |

[Seven custom nodes](comfy-node/ComfyUI-StageDesk-Tools/) support these workflows.

- `WanSequentialCFGPatch` runs positive and negative passes in sequence. `WanStageMemoryUnload` frees memory between stages.
- `Wan22CinemaSamplerAdvanced` uses explicit sigmas for the 16-step HD schedule, switching at `0.893` after six high-noise steps.
- `Stage3DCameraEmbedding` feeds the 3D camera path into Wan. `WanCameraFirstLastToVideo` and `Wan22FunControlStartImageToVideo` condition camera and control shots on keyframes.
- `Wan22MotionImageToVideo` scales motion amplitude.

Bring licensed weights and override compatible filenames in `config/models.local.json`. The 8 GB target is a configuration guide, with no measured VRAM peak or speed claim. [8 GB playbook](docs/8GB-VRAM-PLAYBOOK.md) · [Model recipes](docs/MODEL-RECIPES.md) · [Custom LoRAs](docs/CUSTOM-LORA-GUIDE.md)

## StageDesk × CrewDesk

StageDesk is the **AI production studio**; [CrewDesk](https://github.com/chantellemah273-blip/CrewDesk) is the companion **AI office**. Each project is developed and open-sourced independently — you can run either one alone, and neither repository bundles the other.

When connected, CrewDesk bots can hand a creative task to the StageDesk canvas director, follow the generation job, show a production and result card in chat, and open the exact canvas through a `/#/canvas/<id>` deep link. See the [CrewDesk integration guide](docs/CREWDESK-INTEGRATION.md) for the real endpoints, environment variables and walking-through steps.

## Guides

| Guide | What it covers |
| --- | --- |
| [8GB VRAM Playbook](docs/8GB-VRAM-PLAYBOOK.md) | Quantization choices, weight overrides, single-GPU queue, VAE tiling, resolution and OOM troubleshooting on an 8GB laptop. |
| [Custom LoRA Guide](docs/CUSTOM-LORA-GUIDE.md) | CLI workflow, `.safetensors` validation, registry schema, compatibility matrix and current single-LoRA limits. |
| [Mobile, iPad & Remote Access](docs/MOBILE-IPAD-REMOTE.md) | LAN access, PWA install, mobile gestures and save/share, remote proxy security and sanitized frp examples. |
| [CrewDesk Integration](docs/CREWDESK-INTEGRATION.md) | Chat-to-canvas workflow, `MINIMAX_GATEWAY_URL` / `MINIMAX_STUDIO_URL`, API endpoints and deep links. |
| [Model Recipes & Director Setup](docs/MODEL-RECIPES.md) | ComfyUI nodes, per-pipeline weight slots, readiness checks and OpenAI-compatible director configuration. |

All guides have a Simplified Chinese edition (`*.zh.md`).

## Quick Start

Requirements: **Node.js 22 or newer** (Node 24 tested on Windows) and npm. ComfyUI, model weights and FFmpeg are optional for the zero-GPU tour and required for real generation.

### Zero-GPU tour (UI, canvas, 3D stage and mock/offline capabilities)

```sh
git clone https://github.com/chantellemah273-blip/StageDesk.git
cd StageDesk
npm ci
npm --prefix web ci
npm run dev
```

Open `http://127.0.0.1:3310`. The Vite dev server proxies `/api` and `/health` to the gateway on `http://127.0.0.1:3308`.

- The gateway starts without ComfyUI and exposes the mock provider (`mock-qwen`). Real jobs stay disabled unless `AIGC_ALLOW_GENERATE=1` is set.
- The infinite canvas, asset library, project memory, director configuration and 3D white-model viewport (WebGL2) work in the browser without any GPU model. Baking control videos and all media processing need FFmpeg.
- For a fully fabricated UI demo, opt in to the mock backend: `VITE_ALLOW_MOCK_BACKEND=1 npm run dev` (PowerShell: `$env:VITE_ALLOW_MOCK_BACKEND='1'; npm run dev`). This is for offline UI work only — never enable it in production.

### Full local GPU deployment

1. **Install ComfyUI** (not bundled). Start it at `http://127.0.0.1:8188` (configurable with `COMFYUI_URL`). Copy `comfy-node/ComfyUI-StageDesk-Tools` into your `ComfyUI/custom_nodes/` directory, install the third-party node packs your chosen pipelines need, and restart ComfyUI. See [Model Recipes](docs/MODEL-RECIPES.md).
2. **Download weights from official or lawful sources** and place them where ComfyUI can see them. If your file names or quantizations differ from the defaults, copy `config/models.example.json` to `config/models.local.json` and override only the fields you need (or point `STAGEDESK_MODEL_CONFIG` at your file).
3. **Configure environment variables.** `AIGC_ALLOW_GENERATE=1` is required to enable real generation. Other common values:

   | Variable | Purpose | Default |
   | --- | --- | --- |
   | `STAGEDESK_HOST` / `STAGEDESK_PORT` | Gateway bind address and port | `127.0.0.1` / `3308` |
   | `STAGEDESK_DATA_DIR` | Runtime data (`data/` by default) | `<repo>/data` |
   | `COMFYUI_URL` | ComfyUI API endpoint | `http://127.0.0.1:8188` |
   | `COMFYUI_ROOT` | ComfyUI install root; used by `lora:install` and default path lookups | empty |
   | `FFMPEG_PATH` | FFmpeg binary for probing, muxing, proxies, exports | `ffmpeg` on `PATH` |
   | `FFPROBE_PATH` | ffprobe binary for video probing | `ffprobe` on `PATH` |
   | `AIGC_ALLOW_GENERATE` | Must be `1` to dispatch real jobs | disabled |
   | `DIRECTOR_API_KEY` / `DEEPSEEK_API_KEY` | Optional default key for the director (UI can save a key too) | empty |
   | `QWEN_BASE_URL` / `QWEN_MODEL` | Local OpenAI-compatible LLM and the director's `local-qwen` profile | `http://127.0.0.1:8316/v1` / `qwen3.6` |
   | `STAGEDESK_MODEL_CONFIG` | Alternative model override JSON | `config/models.local.json` |
   | `STAGEDESK_LORA_CONFIG` | Alternative LoRA registry JSON | `config/loras.local.json` |

4. **Start the production single-port server:**

   ```sh
   npm run build
   npm start
   ```

   Open `http://127.0.0.1:3308`. The gateway serves the built `web/dist` and the API on one port.

> `npm start`, `npm run dev`, `npm run lora:*`, the remote proxy and both `.cmd` launchers automatically read the root `.env` if present. Shell values win, even empty strings. Set `STAGEDESK_SKIP_DOTENV=1` in the shell to skip automatic loading. Explicit `node --env-file=.env` still works. Keep secrets out of `VITE_` variables, which can reach the browser.
>
> `.env.example` is a template that lists these variables (including `AIGC_ALLOW_GENERATE`, `FFPROBE_PATH`, `DEEPSEEK_API_KEY`, `QWEN_BASE_URL` and `QWEN_MODEL`) with secrets left blank. `.env` is ignored by Git; never commit real keys.

### Development mode

`npm run dev` starts the gateway on `127.0.0.1:3308` and the Vite dev server on `127.0.0.1:3310` together. Use `npm run verify` to run typecheck, all server and web tests, and the production build.

## Architecture & repo map

| Path | Responsibility |
| --- | --- |
| `web/` | React + Vite + Three.js workbench: desktop and mobile UI, infinite canvas, timeline, 3D stage, director drawer, PWA manifest and icons. |
| `server/` | Node.js gateway: HTTP/WebSocket API, workspace and asset storage (SQLite), model catalog and readiness, ComfyUI graph builders, single-GPU scheduler, canvas director, stage3D CPU renderer, media chain. |
| `comfy-node/ComfyUI-StageDesk-Tools/` | Custom ComfyUI nodes used by Wan pipelines (sequential CFG guard, stage memory unload, camera embedding, first/last-frame conditioning). |
| `config/` | Example templates `models.example.json` and `loras.example.json`; your `*.local.json` files live here and are Git-ignored. |
| `scripts/` | Cross-platform dev launcher, Windows `.cmd` launchers, remote access proxy and its tests. |
| `docs/` | Bilingual user and operator guides. |
| `server/canvas-agent/skills/` | Director rules, pipeline orchestration and style skills loaded by the AI director. |

## Truth & limits (v0.1.0)

- **No bundled models or weights.** Every model route is evaluated live against ComfyUI `/object_info`. A pipeline whose nodes or weights are missing is marked unavailable with its `missing_weights` list; other installed routes and the canvas keep working.
- **Local TTS worker is not bundled.** `generate_speech` spawns `server/scripts/qwen_tts_worker.py` with `QWEN_TTS_PYTHON` (default `<COMFYUI_ROOT or repo>/QwenTTS.venv/Scripts/python.exe` on Windows). That script and its Python environment are not included in this repository. Without them, Qwen3-TTS is reported as unavailable and speech jobs fail.
- **FFmpeg / ffprobe are external.** Video probing, posters, proxies, timeline export, hard-cut concatenation, stage3D control video encoding and speech/ambience muxing require `ffmpeg` on `PATH` or `FFMPEG_PATH` (and `ffprobe` or `FFPROBE_PATH`). Without FFmpeg, the corresponding tests are skipped and media features do not work.
- **LoRA coverage is partial.** User-installed LoRAs are injected into the Krea 2 Turbo and Qwen Image 2.1 text-to-image/edit graphs. Registering entries for other models (for example FLUX or Wan) is metadata-only and never changes LoRA capability or reroutes pipelines. See the [Custom LoRA Guide](docs/CUSTOM-LORA-GUIDE.md) for the exact compatibility matrix and the current single-LoRA limit.
- **No benchmarks are claimed.** Throughput and VRAM headroom depend on your GPU, driver, ComfyUI version, attention backend and quantization.

## Credits & Licenses

StageDesk is released under the [MIT License](LICENSE). Copyright (c) 2026 StageDesk Contributors.

Bundled webfonts in `web/public/fonts/` are locally subsetted from open-source fonts and are covered by the **SIL Open Font License 1.1**:

- **Noto Sans SC** — UI text (`@fontsource/noto-sans-sc` 5.3.0)
- **ZCOOL XiaoWei** — display titles (`@fontsource/zcool-xiaowei` 5.3.0)
- **Zhi Mang Xing** — brand wordmark (`@fontsource/zhi-mang-xing` 5.3.0)

The subsetting scripts are in `web/scripts/build-fonts.py` and `web/scripts/build-font-charset.mjs`. See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) for the bundled font sources and the full SIL Open Font License 1.1 text.

Thanks to [ComfyUI](https://github.com/comfyanonymous/ComfyUI) and the open-source model and custom-node community. Model weights, LoRAs and third-party node packs are not distributed by this repository and remain subject to their own licenses. StageDesk is an independent project.
