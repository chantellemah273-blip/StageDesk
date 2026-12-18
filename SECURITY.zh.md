# StageDesk 安全说明

[English](SECURITY.md)

## 适用范围

StageDesk 是给一个可信用户在自己电脑上运行的单用户应用，不是多租户服务，也没有账号体系。

- **网关默认信任任何能连上它的人。** 默认只监听 `127.0.0.1:3308`（`STAGEDESK_HOST`）。HTTP 与 WebSocket 请求携带 Origin 时，网关会检查主机名与端口。非浏览器客户端可以省略该请求头，网关本身没有登录鉴权。任何能连上该端口的人都可以读取资产、修改画布和提交任务。除非你明确接受局域网暴露，否则请始终保持 `STAGEDESK_HOST=127.0.0.1`。
- **ComfyUI 同样没有鉴权。** StageDesk 通过 `COMFYUI_URL`（默认 `http://127.0.0.1:8188`）访问 ComfyUI。严禁把 `3308` 或 `8188` 端口直接裸露到公网。
- **本地进程以当前用户权限运行。** StageDesk 会发起 ComfyUI 请求、启动 FFmpeg / ffprobe、可选的 Python 媒体元数据脚本、可选的 Qwen TTS 工作脚本，以及画布导演的模型调用。配置后的 AI 导演可以按照模型输出与计划校验器的结果创建、修改、重跑、取消画布节点并派发 GPU 任务。请把工作台视为受信任的本地自动化工具，而不是安全沙箱。
- **提示词与所选媒体只会发往你配置的端点。** 导演会把任务文本、画布快照与预览图发送到配置的 OpenAI 兼容端点；除非你把 `COMFYUI_URL` 指向别处，ComfyUI 默认留在本机。

## 数据会去哪里

| 入口 | 数据与边界 |
| --- | --- |
| AI 导演 | 任务文本、画布节点元数据、项目记忆 / 日志摘录、所选资产摘要与图片预览会发送到配置的导演端点（`data/state/canvas-agent-config.json` 中的 `base_url`，或 `DIRECTOR_BASE_URL` / `QWEN_BASE_URL`）。在界面中保存的 API Key 会以明文写入该配置文件。 |
| 本地 LLM 提供方 | 聊天上下文与所选资产元数据可能发送到 `QWEN_BASE_URL`（默认 `http://127.0.0.1:8316/v1`）。 |
| ComfyUI | 提示词、参考 / 控制素材、蒙版与工作流参数会提交到 `COMFYUI_URL`。上传输入会暂存到数据目录。 |
| 本地存储 | `.env`、`config/*.local.json` 以及 `data/` 下的全部内容（SQLite 索引、画布、输出、输入、缓存，以及包含导演配置与远程访问凭据的 `state/`）都应视为私有，默认已被 Git 忽略。 |
| 远程访问 | 可选远程代理读取构建后的前端，并把 `/api` 与 `/health` 转发到回环上游。会话 Cookie、密码、令牌与登录尝试都留在你的主机上。 |
| 外部链接 | StageDesk 不包含遥测或更新检查，只会访问你配置的端点。 |

## 远程访问

不要把 `3308` 或 `8188` 做端口转发。需要从其它设备或公网访问时，请把监听 `127.0.0.1:3311` 的 `scripts/remote-workbench-proxy.mjs` 部署在 **HTTPS 反向代理或隧道之后**：

```sh
node scripts/remote-workbench-proxy.mjs --init   # 生成 data/state/remote-access.json
node scripts/remote-workbench-proxy.mjs          # 监听 127.0.0.1:3311
```

- 代理要求在 `/_remote/login` 使用密码登录（首次初始化自动生成并保存在 `data/state/remote-access.json`，可用 `REMOTE_PROXY_STATE_FILE` 改路径）。
- 会话 Cookie（`stagedesk_remote_auth`）使用 HMAC-SHA256 签名，带 `HttpOnly`、`SameSite=Lax`，有效期 30 天；请求携带 `X-Forwarded-Proto: https` 时会附加 `Secure`。
- 同一 IP 在 15 分钟内失败 10 次会收到 HTTP 429 与 `Retry-After`。登录请求体上限 8 KB。
- 写操作与 WebSocket 升级在 `Sec-Fetch-Site` 为 `cross-site`，或 `Origin` 与 `Host` / `X-Forwarded-Host`（结合转发协议）不匹配时会被拒绝。
- 转发到上游网关前会剥离代理自己的认证 Cookie。
- 静态文件服务会拒绝路径穿越、逃出 `web/dist` 的符号链接以及非法 Windows 路径字符；媒体响应支持字节分片。只有 `/manifest.webmanifest` 与两个 PWA 图标可以免登录访问。
- 上游必须是回环 HTTP。代理自身**不**终止 TLS，也不会自动启动隧道；HTTPS 由你的反向代理或 frp / 隧道负责。只应信任由你控制的代理传入的 `X-Forwarded-For` / `X-Forwarded-Proto`，因为登录限流会优先采用第一个转发 IP。

仅限局域网的 iPad / 手机访问，请使用可信的私有网络，并把防火墙规则限制在本地子网。具体步骤与脱敏 frp 示例见 [手机 / iPad 与安全远程访问](docs/MOBILE-IPAD-REMOTE.zh.md)。

## 绝不提交

请勿把 `.env`、`.env.*`（`.env.example` 除外）、`config/*.local.json`、`data/`、模型权重、LoRA 文件、数据库、日志、生成媒体以及含隐私内容的截图提交到 Git。仓库的 `.gitignore` 已覆盖这些路径，但每次提交前仍请检查 `git status` 与 `git diff --cached`。

## 如何报告

若在 GitHub 的 [Security 页面](https://github.com/chantellemah273-blip/StageDesk/security) 看到 **Report a vulnerability**，请通过该入口私下提交。若尚未开放，请只在 [Issues](https://github.com/chantellemah273-blip/StageDesk/issues) 留下「请求私下联系维护者」和你愿意公开的联络方式，等建立私下渠道后再说明情况。

请提供受影响的版本或提交、系统环境、影响范围、最小化的虚构复现示例和建议修复。不要提交密钥、Cookie、真实会话、完整日志、私人媒体、未脱敏截图、本机路径或可直接利用的细节。若凭据可能已经暴露，应立即在对应服务撤销或轮换。
