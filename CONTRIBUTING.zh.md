# 参与 StageDesk

[English](CONTRIBUTING.md)

欢迎从一次可以复现的体验问题开始。Issue 和 PR 都可以用中文或英文提交。请使用虚构数据，避免透露聊天内容、私人项目文件、模型密钥、本机路径或设备地址。

## 在本机运行

需要 Node.js 22 或更高版本，Windows 推荐 Node 24。请在自己的 fork 上从 `main` 新建分支。只做界面和自动化测试时，无需真实密钥、模型权重、ComfyUI 或 FFmpeg。

```sh
git clone https://github.com/chantellemah273-blip/StageDesk.git
cd StageDesk
npm ci
npm --prefix web ci
npm run dev
```

开发模式下，Vite 页面默认位于 `http://127.0.0.1:3310`（可用 `VITE_PORT` 修改），并把 `/api` 与 `/health` 代理到 `http://127.0.0.1:3308` 的网关。`npm run dev` 会同时启动两个进程。不要让测试连接你正在使用的正式工作台。

如需用 `.env` 配置变量，请注意所有 npm 脚本都**不会**自动加载 `.env`。请在 shell 中导出变量，或使用 Node 内置参数：

```sh
node --env-file=.env scripts/dev.mjs
```

## 从哪里读起

| 想改什么 | 入口 |
| --- | --- |
| 服务启动、静态文件、健康检查、WebSocket | [网关](server/server.mjs) · [运行时 / 环境变量](server/runtime.mjs) · [事件](server/gateway-events.mjs) |
| 任务、队列、恢复与取消 | [AIGC 服务](server/aigc.mjs) · [GPU 租约](server/gpu-lease.mjs) · [核心安全测试](server/test-core-safety.mjs) |
| ComfyUI 计算图与管线 | [图构建器](server/graphs/builders.mjs) · [模型目录](server/models/registry.mjs) |
| 自定义 LoRA 注册表与 CLI | [LoRA 注册表](server/krea-registry.mjs) · [LoRA 工具](server/tools/lora-helper.mjs) · [工具测试](server/test-lora-helper.mjs) |
| REST 契约、资产、工作区、时间线 | [Stage 2 路由](server/stage2-router.mjs) · [资产](server/assets.mjs) · [视频链路](server/video-chain.mjs) |
| 画布存储、导演、计划校验、质检 | [画布存储](server/canvas-store.mjs) · [画布代理路由](server/canvas-agent/router.mjs) · [编排器](server/canvas-agent/orchestrator.mjs) · [计划校验](server/canvas-agent/plan-validator.mjs) · [视觉质检](server/canvas-agent/vision-qc.mjs) |
| 3D 白模舞台 | [舞台规格](server/stage3d-spec.mjs) · [CPU 渲染器](server/stage3d-renderer.mjs) · [视口](web/src/modules/canvas/Stage3DViewport.tsx) |
| 移动端 / PWA 与下载分享 | [移动端样式](web/src/styles/mobileStudio.css) · [下载工具](web/src/utils/download.ts) · [缩放拦截](web/src/utils/preventPinchZoom.ts) |
| 远程访问代理 | [远程代理](scripts/remote-workbench-proxy.mjs) · [代理测试](scripts/test-remote-workbench-proxy.mjs) |
| ComfyUI 自研节点 | [StageDesk 节点](comfy-node/ComfyUI-StageDesk-Tools/__init__.py) |

## 提交前

- `web/` 保持严格 TypeScript。修改 API 载荷时，请同步更新服务端校验、网关适配器与测试。修改模型目录时，请保持 `server/models/registry.mjs`、`server/krea-registry.mjs`、`config/models.example.json` 与 `web/src/config/creationModels.ts` 一致。
- 修复问题请补充能在旧代码上失败的行为测试。使用隔离的临时目录与模拟 ComfyUI / HTTP 服务；测试不得依赖开发机上已有的 `.env`、`data/`、真实 ComfyUI 或 GPU 权重。
- 执行 `npm run verify`，它会依次运行：

  1. `npm run typecheck` —— `web/` 下的 `tsc -b`
  2. `npm test` —— `npm run test:server`（对 12 个服务端 / 代理测试文件执行 `node --test`）与 `npm run test:web`（`web/` 下的 `vitest run`）
  3. `npm run build` —— Vite 生产构建

- **FFmpeg 完整验证说明。** 视频探测 / 代理 / 导出、无转场硬切拼接、stage3D 控制视频烘焙、台词合流等集成测试在 `ffmpeg -version` 失败时会被跳过，并打印 `ffmpeg not found; set FFMPEG_PATH to run`。被跳过不等于通过。要做完整验证，请安装 FFmpeg 并加入 `PATH`，或在运行 `npm run verify` 前设置 `FFMPEG_PATH`（`ffprobe` 对应 `FFPROBE_PATH`）：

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

  可选 Python 元数据探测通过 `STAGEDESK_PYTHON`（默认 `python`）执行；缺少 Pillow / OpenCV 时会退化为 `metadata_error` 字段。
- 检查 `git diff --cached`，确认没有密钥、真实对话、上传文件、模型权重、LoRA 权重、日志、个人路径或运行时数据。界面改动请附脱敏截图，模拟或脚本场景请明确标注。
- 请保持双语文档同步：修改 `README.md` / `docs/*.md` 中描述的行为或配置时，请同步更新对应的 `.zh.md`。

## 提交规范

- 提交标题使用祈使语气，约 72 字符以内，可加范围前缀：`queue: recover submitting jobs by client_id`、`docs: clarify remote proxy auth`。正文说明原因与用户可观察的行为变化。
- 每次提交聚焦一个逻辑变更。不要无说明地混合依赖升级、重构与行为修改。
- 说明可观察差异、验证方式、仍未测试的设备或模型管线以及潜在兼容性影响。Windows 专用路径请说明是否在 Windows 实测。
- 评审时保持友善与具体。请阅读[行为准则](CODE_OF_CONDUCT.zh.md) 与[安全报告](SECURITY.zh.md#如何报告)。

[指南](README.zh.md#指南) · [安全说明](SECURITY.zh.md) · [行为准则](CODE_OF_CONDUCT.zh.md)
