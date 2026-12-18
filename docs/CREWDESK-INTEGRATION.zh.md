# CrewDesk 联动指南

[English](CREWDESK-INTEGRATION.md) · [返回首页](../README.zh.md) · [模型接入指南](MODEL-RECIPES.zh.md) · [手机 / 远程访问](MOBILE-IPAD-REMOTE.zh.md)

## 1. 两个独立项目，一条完整工作流

| 项目 | 定位 | 仓库 |
| --- | --- | --- |
| [CrewDesk](https://github.com/chantellemah273-blip/CrewDesk) | **AI 办公室** —— 多个 Bot、聊天、交接、任务跟踪、记忆、日程与语音。 | 独立仓库与独立发版。 |
| StageDesk | **AI 制片厂** —— 无限画布、AI 画布导演、ComfyUI 管线、单 GPU 队列、3D 白模舞台、时间线与资产。 | 本仓库。 |

两个项目均独立开源、均可单独运行；两个仓库互不内置对方，也都不分发 ComfyUI 或模型权重。联动是可选项：接上之后，CrewDesk 的 Bot 可以把创作任务交给 StageDesk 画布导演，在聊天里跟踪生成任务、展示制作卡与成品卡，并通过深链打开对应画布。

桥接契约定义在 CrewDesk 侧（CrewDesk 仓库的 `docs/STUDIO.md`）。其环境变量沿用 `MINIMAX_GATEWAY_URL` 与 `MINIMAX_STUDIO_URL` 这两个名字；它们属于 CrewDesk 桥接配置，不是 StageDesk 的模型设置。

## 2. CrewDesk 对 StageDesk 的预期

根据 CrewDesk 的 `docs/STUDIO.md`：

- `MINIMAX_GATEWAY_URL` 是 **CrewDesk 服务端**能够访问的工作台网关地址，必须提供项目画布、导演派单、生成任务与资产接口。直接填 ComfyUI 地址或通用模型 API 地址无法提供这套接口。
- `MINIMAX_STUDIO_URL` 是**浏览器**可以打开的工作台前端地址。聊天与通话详情通过 `/#/canvas/<id>` 回到对应项目。
- 当 `MINIMAX_STUDIO_URL` 是回环地址而从手机打开 CrewDesk 时，回环会指向手机自身；此时需要配置手机真正可达且受保护的前端地址。
- 不要把网关直接暴露到公网。
- 未配置网关时，CrewDesk 不向模型提供工作台工具。旧配置里保存的 `settings.minimaxGatewayUrl` 也会被视为已配置；要停用联动，请同时移除两处网关设置。
- 接上工作台后先询问“现在有哪些可用的生图模型”，确认可用再提交小任务。收到制作卡表示任务已进入跟踪流程；只有收到成品才算确认交付。若回执不确定，先去画布核对，避免重复提交。

## 3. 该契约背后的 StageDesk 真实端点

以下端点均存在于 `server/stage2-router.mjs`、`server/canvas-store.mjs`、`server/canvas-agent/router.mjs` 与 `server/server.mjs`。JSON 响应都带 `ok: true/false`。

| 能力 | 端点 | 说明 |
| --- | --- | --- |
| 健康检查 | `GET /health` 或 `GET /api/health` | 返回网关状态、`product: "StageDesk"`、ComfyUI 是否健康、`live_generation` 与 GPU 租约状态。 |
| 项目画布列表 | `GET /api/canvases` | 列出已保存画布（`id`、`title`、`updated_at`、`node_count`）。 |
| 画布读写 / 删除 | `GET /api/canvases/<canvas_id>`、`PUT /api/canvases/<canvas_id>`、`DELETE /api/canvases/<canvas_id>` | JSON 画布文档，包含节点、连线、视口与时间线；ID 需匹配 `[a-zA-Z0-9_-]{1,64}`。`delete_assets=1` 会同时执行受保护的资产清理。 |
| 导演派单 | `POST /api/canvases/<canvas_id>/agent/dispatch` | 请求体：`task`（字符串），可选 `selected_refs`、`workspace_id`、`canvas_snapshot`。以 Server-Sent Events（`data: {...}` 行）返回 `status`，随后是 `result` 或 `error`。导演校验并把计划落到画布，同时可派发任务。 |
| 其它画布代理动作 | `POST /api/canvases/<id>/agent/execute`、`/agent/cancel`、`/agent/rerun`、`/agent/remove`、`/agent/caption`；`POST /api/canvases/<id>/pipeline/resume`；`GET/PUT /api/canvases/<id>/memory`、`POST /api/canvases/<id>/journal/append` | 计划确认、定向取消、节点重跑、视觉注释、项目记忆与日志。 |
| 提交生成任务 | `POST /api/jobs` | 请求体：`{ tool, input, workspace_id? }`。支持 `generate_image`、`edit_image`、`generate_video`、`upscale_image`、`upscale_video`、`add_video_audio`、`generate_speech`、`mux_video_audio` 等工具。返回 HTTP 202 与 `job_id`；`generate_image` 在 `input.count > 1` 时返回带 `jobs[]` 的批量结果。 |
| 任务状态 / 输出 / 取消 | `GET /api/jobs/<job_id>`、`GET /api/jobs/<job_id>/output`、`POST /api/jobs/<job_id>/cancel` | 输出返回已验证的资产 ID；取消只针对指定 prompt。 |
| 任务列表 | `GET /api/jobs?workspace_id=...` | 会从提供方刷新未终态任务，并返回该工作区的任务历史。 |
| 资产 | `GET /api/assets/<asset_id>`、`/file`、`/thumbnail`、`/poster`、`/proxy`、`/lineage` | 元数据不会泄露物理路径；`/file` 以字节分片提供原始文件；`lineage` 返回派生历史。 |
| 资产上传 | `POST /api/assets?type=image\|video&name=...` | 原始请求体上传（最大 512 MB），界面同样可用。 |
| 模型就绪 | `GET /api/models` | 实时对照 ComfyUI `/object_info` 与模型目录，返回带 `available`、`missing_weights` 的 `catalog` 与 `routes`。 |
| LoRA 注册表 | `GET /api/krea/loras` | 列出用户注册的 LoRA 及可用状态。 |
| 实时事件 | WebSocket `/api/ws` | 网关事件总线（任务、资产、画布与工具事件）。 |

### 画布深链

StageDesk 使用 `HashRouter`（`web/src/main.tsx`），并注册了 `/canvas` 与 `/canvas/:canvasId` 路由（`web/src/modules/canvas/index.tsx`）。因此画布的浏览器地址为：

```text
<MINIMAX_STUDIO_URL>/#/canvas/<canvas_id>
```

例如使用生产单端口服务时：`http://127.0.0.1:3308/#/canvas/my_shot_board`。工作台首页为 `/#/work`。

## 4. 一步步接入

### 第 1 步 —— 启动已装好模型的 StageDesk

1. 安装 ComfyUI、`comfy-node/ComfyUI-StageDesk-Tools`，以及你所需管线的第三方节点与权重（见 [模型接入指南](MODEL-RECIPES.zh.md)）。
2. 配置网关并开启真实生成。使用 `.env` 与 Node 环境变量加载的示例：

   ```sh
   npm ci
   npm --prefix web ci
   npm run build
   node --env-file=.env server/server.mjs
   ```

   `.env` 至少需要 `AIGC_ALLOW_GENERATE=1`、正确的 `COMFYUI_URL`、`COMFYUI_ROOT`，以及 `config/models.local.json` 中的权重覆盖。若想用 `npm run dev`，同样会让网关运行在 `3308`、Vite 前端运行在 `3310`。

3. 在同一台机器上验证：

   ```sh
   curl http://127.0.0.1:3308/health
   curl http://127.0.0.1:3308/api/models
   ```

   确认 `/health` 中 `live_generation` 为 `true`，且 `catalog` 中你需要的模型为 `available`。

### 第 2 步 —— 配置 CrewDesk

在 CrewDesk 项目中打开 `.env` 写入以下两个值，然后重启 CrewDesk。

StageDesk 生产单端口（界面与 API 都在 `3308`）：

```dotenv
MINIMAX_GATEWAY_URL=http://127.0.0.1:3308
MINIMAX_STUDIO_URL=http://127.0.0.1:3308
```

开发模式（API 在 `3308`，Vite 界面在 `3310`）：

```dotenv
MINIMAX_GATEWAY_URL=http://127.0.0.1:3308
MINIMAX_STUDIO_URL=http://127.0.0.1:3310
```

如果 CrewDesk 旧配置里保存了 `settings.minimaxGatewayUrl`，即使没有 `.env` 也会被视为已配置；想停用或重置联动时请同时移除两处设置。

> [!WARNING]
> `MINIMAX_STUDIO_URL` 是给用户浏览器打开的地址。如果用户从手机或另一台电脑打开 CrewDesk，`127.0.0.1` 指向的是那台设备而不是你的工作站。请改为可达且受保护的前端地址——同一局域网可用局域网地址，跨网络请使用 [手机 / 远程访问指南](MOBILE-IPAD-REMOTE.zh.md) 中的 HTTPS 远程代理。`MINIMAX_GATEWAY_URL` 只应保留在 CrewDesk 服务端与 StageDesk 网关之间（回环或可信私有网络），切勿把 `3308` 直接发布到公网。

### 第 3 步 —— 走通“聊天派单 → 画布生成 → 成品卡回传”

1. 打开 CrewDesk，例如先问：**“现在有哪些可用的生图模型？”** CrewDesk 可在提交任务前查询 StageDesk 的模型就绪状态。
2. 给出一个小任务，例如：*“画一张天台电影夜的横版海报。远处有城市的灯，近处有一把空椅子。先让我看看构图。”*
3. CrewDesk 的 Bot 把任务交给 StageDesk。StageDesk 会创建 / 更新画布，导演校验计划并派发 GPU 任务；CrewDesk 在聊天中展示带工作台状态的**制作卡**。
4. 任务完成后，StageDesk 保存资产并返回结果，CrewDesk 在聊天中展示**成品卡**。
5. 点击 CrewDesk 中的画布引用，即可通过 `<MINIMAX_STUDIO_URL>/#/canvas/<id>` 打开 StageDesk 工作台，查看节点、血缘、时间线或重跑某个镜头。
6. 后续镜头继续沿用同一画布 / 项目上下文。若不确定回执是否到达，先到 StageDesk 画布核对，不要重复提交同一任务。

## 5. 已验证与未验证

- 上述端点、环境变量名与深链路由均已对照 StageDesk 源码（`server/stage2-router.mjs`、`server/canvas-store.mjs`、`server/canvas-agent/router.mjs`、`server/server.mjs`、`web/src/main.tsx`、`web/src/modules/canvas/index.tsx`）以及 CrewDesk 公开的 `docs/STUDIO.md` 核对。
- 仓库测试覆盖 StageDesk 的 API 与画布契约，但不运行 CrewDesk，也不执行真实模型生成。CrewDesk 自身的预告说明也写明其预告使用脚本 / 模拟网关与预渲染素材，不能代表真实 GPU 生成。
- 模型是否可用完全取决于你安装的 ComfyUI 节点与权重。收到制作卡只代表任务进入跟踪流程，只有收到成品输出才代表交付完成。
