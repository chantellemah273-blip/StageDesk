# CrewDesk Integration

[简体中文](CREWDESK-INTEGRATION.zh.md) · [Back to Home](../README.md) · [Model Recipes](MODEL-RECIPES.md) · [Mobile & Remote](MOBILE-IPAD-REMOTE.md)

## 1. Two independent projects, one workflow

| Project | Role | Repository |
| --- | --- | --- |
| [CrewDesk](https://github.com/chantellemah273-blip/CrewDesk) | **AI office** — bots, chat, handoffs, task tracking, memory, scheduling and voice. | Its own repository and release. |
| StageDesk | **AI production studio** — infinite canvas, AI canvas director, ComfyUI pipelines, single-GPU queue, 3D blocking stage, timeline and assets. | This repository. |

Each project is open-sourced and can run completely on its own. Neither repository bundles the other, and neither ships ComfyUI or model weights. Integration is optional: when connected, a CrewDesk bot can hand a creative task to the StageDesk canvas director, follow the generation job in chat, display a production card and a finished result card, and open the exact canvas with a deep link.

The bridge contract lives in CrewDesk (`docs/STUDIO.md` in the CrewDesk repository). Its environment variables keep the names `MINIMAX_GATEWAY_URL` and `MINIMAX_STUDIO_URL`; these are CrewDesk bridge settings, not StageDesk model settings.

## 2. What CrewDesk expects from StageDesk

From CrewDesk's `docs/STUDIO.md`:

- `MINIMAX_GATEWAY_URL` is the workbench gateway address that the **CrewDesk server** can reach. It must expose the project canvas, director dispatch, generation job and asset endpoints. Pointing it at raw ComfyUI or a generic model API does not provide these endpoints.
- `MINIMAX_STUDIO_URL` is the workbench frontend address that a **browser** can open. Chat and call details return to the project through `/#/canvas/<id>`.
- When `MINIMAX_STUDIO_URL` is a loopback address and CrewDesk is opened from a phone, the loopback points at the phone itself; configure a protected frontend address the phone can actually reach.
- Do not expose the gateway directly to the public internet.
- When no gateway is configured, CrewDesk does not offer workbench tools to the model. An old `settings.minimaxGatewayUrl` in a saved configuration is also treated as configured; remove both gateway settings to disable integration.
- Ask what image generation models are available before submitting a small task. Receiving a production card means the task entered tracking; only a finished output confirms delivery. If a receipt is uncertain, check the canvas first to avoid duplicate submission.

## 3. StageDesk endpoints behind that contract

These endpoints exist in `server/stage2-router.mjs`, `server/canvas-store.mjs`, `server/canvas-agent/router.mjs` and `server/server.mjs`. All JSON responses carry `ok: true/false`.

| Capability | Endpoint | Notes |
| --- | --- | --- |
| Health | `GET /health` or `GET /api/health` | Returns gateway status, `product: "StageDesk"`, whether ComfyUI is healthy, `live_generation` and GPU lease status. |
| Project canvases | `GET /api/canvases` | Lists saved canvases (`id`, `title`, `updated_at`, `node_count`). |
| Canvas read/write/delete | `GET /api/canvases/<canvas_id>`, `PUT /api/canvases/<canvas_id>`, `DELETE /api/canvases/<canvas_id>` | JSON canvas document with nodes, edges, viewport and timeline; IDs match `[a-zA-Z0-9_-]{1,64}`. `delete_assets=1` also runs guarded asset cleanup. |
| Director dispatch | `POST /api/canvases/<canvas_id>/agent/dispatch` | Body: `task` (string), optional `selected_refs`, `workspace_id`, `canvas_snapshot`. Responds with Server-Sent Events (`data: {...}` lines) containing `status`, then `result` or `error`. The director validates and applies a plan to the canvas and can enqueue jobs. |
| Other canvas agent actions | `POST /api/canvases/<id>/agent/execute`, `/agent/cancel`, `/agent/rerun`, `/agent/remove`, `/agent/caption`; `POST /api/canvases/<id>/pipeline/resume`; `GET/PUT /api/canvases/<id>/memory`, `POST /api/canvases/<id>/journal/append` | Plan confirmation, targeted cancellation, node reruns, vision captions, memory and journal. |
| Generation job submit | `POST /api/jobs` | Body: `{ tool, input, workspace_id? }`. Supported tools include `generate_image`, `edit_image`, `generate_video`, `upscale_image`, `upscale_video`, `add_video_audio`, `generate_speech`, `mux_video_audio`. Returns HTTP 202 with `job_id`; `generate_image` with `input.count > 1` returns a batch with `jobs[]`. |
| Job status/output/cancel | `GET /api/jobs/<job_id>`, `GET /api/jobs/<job_id>/output`, `POST /api/jobs/<job_id>/cancel` | Output returns verified asset IDs; cancellation is targeted to the specific prompt. |
| Jobs list | `GET /api/jobs?workspace_id=...` | Refreshes non-terminal jobs from the provider and returns job history for a workspace. |
| Assets | `GET /api/assets/<asset_id>`, `/file`, `/thumbnail`, `/poster`, `/proxy`, `/lineage` | Metadata avoids leaking physical paths; `/file` serves original bytes with Range support; lineage returns derivation history. |
| Asset upload | `POST /api/assets?type=image\|video&name=...` | Raw body upload (up to 512 MB); also reachable via the UI. |
| Model readiness | `GET /api/models` | Evaluates live ComfyUI `/object_info` against the catalog and returns `catalog` + `routes` with `available` and `missing_weights`. |
| LoRA registry | `GET /api/krea/loras` | Lists user-registered LoRAs with availability. |
| Realtime events | WebSocket `/api/ws` | Gateway event bus (job, asset, canvas and tool events). |

### Canvas deep link

StageDesk uses `HashRouter` (`web/src/main.tsx`) and registers `/canvas` and `/canvas/:canvasId` (`web/src/modules/canvas/index.tsx`). Therefore the browser link for a canvas is:

```text
<MINIMAX_STUDIO_URL>/#/canvas/<canvas_id>
```

For example, with the production single-port server: `http://127.0.0.1:3308/#/canvas/my_shot_board`. The workbench home is `/#/work`.

## 4. Step-by-step setup

### Step 1 — Start StageDesk with the models you need

1. Install ComfyUI and `comfy-node/ComfyUI-StageDesk-Tools` plus the third-party nodes and weights for your chosen pipelines (see [Model Recipes](MODEL-RECIPES.md)).
2. Configure the gateway and enable real generation. Example using `.env` and Node's env loader:

   ```sh
   npm ci
   npm --prefix web ci
   npm run build
   node --env-file=.env server/server.mjs
   ```

   Your `.env` needs at least `AIGC_ALLOW_GENERATE=1`, the correct `COMFYUI_URL`, `COMFYUI_ROOT` and any weight overrides in `config/models.local.json`. If you prefer `npm run dev`, start it the same way the gateway runs on `3308` and the Vite frontend runs on `3310`.

3. Verify from the same machine:

   ```sh
   curl http://127.0.0.1:3308/health
   curl http://127.0.0.1:3308/api/models
   ```

   Confirm `live_generation` is `true` in `/health` and that the models you expect are `available` in `catalog`.

### Step 2 — Configure CrewDesk

In the CrewDesk project, open its `.env` and set both values, then restart CrewDesk.

Production single-port StageDesk (UI and API both on `3308`):

```dotenv
MINIMAX_GATEWAY_URL=http://127.0.0.1:3308
MINIMAX_STUDIO_URL=http://127.0.0.1:3308
```

Development mode (API on `3308`, Vite UI on `3310`):

```dotenv
MINIMAX_GATEWAY_URL=http://127.0.0.1:3308
MINIMAX_STUDIO_URL=http://127.0.0.1:3310
```

If CrewDesk has a previously saved `settings.minimaxGatewayUrl`, CrewDesk treats the workbench as configured even without `.env`; remove both settings when you want to disable or reset the connection.

> [!WARNING]
> `MINIMAX_STUDIO_URL` is opened by the user's browser. If the user opens CrewDesk from a phone or another computer, `127.0.0.1` points to that device, not your workstation. Configure a reachable protected frontend address instead — a LAN address for same-network use or the HTTPS remote proxy from the [Mobile & Remote guide](MOBILE-IPAD-REMOTE.md). Keep `MINIMAX_GATEWAY_URL` private between the CrewDesk server and the StageDesk gateway (loopback or a trusted private network). Never publish port `3308` directly on the internet.

### Step 3 — Run the chat-to-canvas flow

1. Open CrewDesk and ask, for example, **“What image generation models are available now?”** CrewDesk can query StageDesk's model readiness before committing work.
2. Give a small first task, for example: *“Draw a landscape poster for rooftop movie night. City lights in the distance, an empty chair in the foreground. Show me the composition first.”*
3. The CrewDesk bot hands the task to StageDesk. A canvas is created/updated, the director validates the plan and queues GPU jobs, and CrewDesk shows a **production card** with the workbench status it received.
4. When the job finishes, StageDesk stores the asset and returns the result. CrewDesk displays the **finished output card** in chat.
5. Click the canvas reference in CrewDesk to open `<MINIMAX_STUDIO_URL>/#/canvas/<id>` in the StageDesk workbench and inspect nodes, lineage, timeline or rerun a shot.
6. For follow-up shots, keep using the same canvas/project context in CrewDesk. If you are unsure whether a receipt arrived, check the StageDesk canvas first rather than submitting the same task again.

## 5. What is verified and what is not

- The endpoints, environment variable names and deep-link route above were checked against StageDesk source (`server/stage2-router.mjs`, `server/canvas-store.mjs`, `server/canvas-agent/router.mjs`, `server/server.mjs`, `web/src/main.tsx`, `web/src/modules/canvas/index.tsx`) and CrewDesk's published `docs/STUDIO.md`.
- The repository test suite covers StageDesk's API and canvas contracts, but it does not run CrewDesk or real model generation. CrewDesk's own preview notes state that its preview used a scripted/mock gateway and pre-rendered artwork; that preview does not prove a live GPU run.
- Model availability depends entirely on your installed ComfyUI nodes and weights. A production card confirms the task entered tracking; only a returned finished output confirms delivery.
