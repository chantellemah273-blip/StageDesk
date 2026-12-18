# Contributing to StageDesk

[简体中文](CONTRIBUTING.zh.md)

A good place to start is a reproducible experience issue. You can submit Issues and PRs in Chinese or English. Use fictional data and avoid disclosing chat content, private project files, model keys, local paths, or device addresses.

## Run locally

Node.js 22 or newer is required; Node 24 is recommended on Windows. Create a branch from `main` in your own fork. UI work and the automated test suite do not require real keys, model weights, ComfyUI, or FFmpeg.

```sh
git clone https://github.com/chantellemah273-blip/StageDesk.git
cd StageDesk
npm ci
npm --prefix web ci
npm run dev
```

In development mode the Vite page is served at `http://127.0.0.1:3310` (override with `VITE_PORT`) and proxies `/api` and `/health` to the gateway on `http://127.0.0.1:3308`. `npm run dev` starts both processes. Do not connect tests to a workbench you are actively using.

To configure values with a `.env` file, remember that none of the npm scripts load `.env` automatically. Export the variables in your shell or use Node's built-in flag:

```sh
node --env-file=.env scripts/dev.mjs
```

## Where to start reading

| What you want to change | Entry points |
| --- | --- |
| Server boot, static serving, health, WebSocket | [Gateway](server/server.mjs) · [Runtime/env](server/runtime.mjs) · [Events](server/gateway-events.mjs) |
| Jobs, queue, recovery and cancellation | [AIGC service](server/aigc.mjs) · [GPU lease](server/gpu-lease.mjs) · [Core safety tests](server/test-core-safety.mjs) |
| ComfyUI graphs and pipelines | [Graph builders](server/graphs/builders.mjs) · [Model catalog](server/models/registry.mjs) |
| Custom LoRA registry and CLI | [LoRA registry](server/krea-registry.mjs) · [LoRA helper](server/tools/lora-helper.mjs) · [Helper tests](server/test-lora-helper.mjs) |
| REST contracts, assets, workspaces, timeline | [Stage 2 router](server/stage2-router.mjs) · [Assets](server/assets.mjs) · [Video chain](server/video-chain.mjs) |
| Canvas storage, director, plan validation, QC | [Canvas store](server/canvas-store.mjs) · [Canvas agent router](server/canvas-agent/router.mjs) · [Orchestrator](server/canvas-agent/orchestrator.mjs) · [Plan validator](server/canvas-agent/plan-validator.mjs) · [Vision QC](server/canvas-agent/vision-qc.mjs) |
| 3D blocking stage | [Stage spec](server/stage3d-spec.mjs) · [CPU renderer](server/stage3d-renderer.mjs) · [Viewport](web/src/modules/canvas/Stage3DViewport.tsx) |
| Mobile/PWA and download/share | [Mobile styles](web/src/styles/mobileStudio.css) · [Download utils](web/src/utils/download.ts) · [Pinch guard](web/src/utils/preventPinchZoom.ts) |
| Remote access proxy | [Remote proxy](scripts/remote-workbench-proxy.mjs) · [Proxy tests](scripts/test-remote-workbench-proxy.mjs) |
| ComfyUI custom nodes | [StageDesk tools node](comfy-node/ComfyUI-StageDesk-Tools/__init__.py) |

## Before submitting

- Keep strict TypeScript in `web/`. When changing API payloads, update the server validator, the gateway adapter and tests together. When changing model catalog entries, keep `server/models/registry.mjs`, `server/krea-registry.mjs`, `config/models.example.json` and `web/src/config/creationModels.ts` consistent.
- For bug fixes, add a behavioral test that fails on the old code. Use isolated temp directories and mock ComfyUI or HTTP servers; tests must not depend on `.env`, `data/`, real ComfyUI, or GPU weights from your development machine.
- Run `npm run verify`. It executes, in order:

  1. `npm run typecheck` — `tsc -b` in `web/`
  2. `npm test` — `npm run test:server` (`node --test` over 12 server/proxy test files) and `npm run test:web` (`vitest run` in `web/`)
  3. `npm run build` — production Vite build

- **FFmpeg verification.** Several integration tests (video probing/proxies/exports, hard-cut concatenation, stage3D control video baking, dialogue mux) are skipped when `ffmpeg -version` fails, with the message `ffmpeg not found; set FFMPEG_PATH to run`. A skipped test is not a pass. For a complete verification, install FFmpeg and either put it on `PATH` or set `FFMPEG_PATH` (and `FFPROBE_PATH` for `ffprobe`) before running `npm run verify`:

  ```sh
  # PowerShell
  $env:FFMPEG_PATH = 'C:\path\to\ffmpeg.exe'
  $env:FFPROBE_PATH = 'C:\path\to\ffprobe.exe'
  npm run verify

  # bash
  export FFMPEG_PATH=/path/to/ffmpeg
  export FFPROBE_PATH=/path/to/ffprobe
  npm run verify
  ```

  The optional Python metadata probe uses `STAGEDESK_PYTHON` (default `python`) and degrades to a `metadata_error` field when Pillow/OpenCV are missing.
- Check `git diff --cached` to confirm there are no secrets, real conversations, uploaded files, model weights, LoRA weights, logs, personal paths, or runtime data. Attach redacted screenshots for UI changes, and label mock or scripted scenarios.
- Keep documentation pairs in sync: when changing behavior or configuration described in `README.md` / `docs/*.md`, update the matching `.zh.md` file too.

## Commit conventions

- Write commit subjects in the imperative mood, at most about 72 characters, optionally scoped: `queue: recover submitting jobs by client_id`, `docs: clarify remote proxy auth`. Use the body to explain why and note user-visible behavior changes.
- Keep one logical change per commit. Do not mix dependency bumps, refactors, and behavior changes without explanation.
- Describe the observable difference, how you verified it, which devices or model pipelines remain untested, and any compatibility impact. State when a Windows-specific path was or was not tested on Windows.
- Be kind and specific in review. See the [Code of Conduct](CODE_OF_CONDUCT.md) and [Security reporting](SECURITY.md#reporting).

[Guides](README.md#guides) · [Security](SECURITY.md) · [Code of Conduct](CODE_OF_CONDUCT.md)
