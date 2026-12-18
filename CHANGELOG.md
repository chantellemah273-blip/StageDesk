# Changelog

## v0.1.0 · 2026-12-18

- Block a shot on a WebGL2 stage, send camera motion to Wan, and arrange references, director plans and output on one infinite canvas.
- Schedule generation on a single GPU with a persistent SQLite queue. Recover accepted jobs by ComfyUI client ID and request memory release on model-family changes.
- Explore the [8 GB recipes](docs/8GB-VRAM-PLAYBOOK.md), seven custom ComfyUI nodes and [local LoRA CLI](docs/CUSTOM-LORA-GUIDE.md). Registered styles affect Krea 2 Turbo and Qwen Image 2.1 graphs.
- Fixed asset listing and upload on fresh databases, restricted HTTP and WebSocket browser origins and corrected LoRA routing for unsupported models.
- Gateway, dev launcher, remote proxy and LoRA CLI read the root `.env`. Shell values take precedence. Export `STAGEDESK_SKIP_DOTENV=1` to opt out. A blank proxy asset directory uses `web/dist`.

Keep the single-user gateway on loopback. Origin checks do not authenticate clients. Real generation requires separate ComfyUI, nodes, licensed weights and explicit enablement. The tour uses prepared media and simulated viewports. GPU performance, physical tablets and live end-to-end rendering through CrewDesk remain unverified.

### 中文摘要

首版提供无限画布、AI 导演、3D 白模运镜、单卡持久队列、[8GB 配方](docs/8GB-VRAM-PLAYBOOK.zh.md)、7 个自研节点与[自定义 LoRA 工具](docs/CUSTOM-LORA-GUIDE.zh.md)。修复空库资产列表与上传、LoRA 路由，收紧 HTTP 和 WebSocket 来源校验。启动时自动读取根目录 `.env`，已有环境变量优先。单用户网关请保持回环监听。真实生成需另配 ComfyUI、节点和合法权重。样片预制，未验证显存峰值、速度、实体平板或双仓真实出片闭环。
