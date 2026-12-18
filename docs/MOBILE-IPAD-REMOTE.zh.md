# 手机 / iPad 与安全远程访问

[English](MOBILE-IPAD-REMOTE.md) · [返回首页](../README.zh.md) · [安全说明](../SECURITY.zh.md) · [CrewDesk 联动指南](CREWDESK-INTEGRATION.zh.md)

StageDesk 为桌面、手机与 iPad 提供同一套响应式工作台，并附带一个可选的带鉴权代理，用于在本机之外访问。本指南涵盖两种场景：

1. **可信局域网** —— 同一 Wi-Fi 下的 iPad / 手机直接连接你的工作站。
2. **公网远程访问** —— 通过监听 `127.0.0.1:3311` 的 `scripts/remote-workbench-proxy.mjs`，并放在 HTTPS（frp 或反向代理）之后对外发布。

> [!IMPORTANT]
> StageDesk 网关（`3308`）与 ComfyUI（`8188`）都**没有鉴权**。严禁把这两个端口直接裸露到公网。远程访问请让网关只监听回环地址，并在前面加一层 HTTPS 鉴权代理。

## 1. 局域网 iPad / 手机直连

### 方案 A —— 开发模式（`npm run dev`）

Vite 在 `3310` 提供界面，并把 `/api` 与 `/health` 代理到 `127.0.0.1:3308` 的网关。

```sh
# PowerShell
$env:VITE_HOST = '0.0.0.0'
npm run dev
```

```sh
# bash
VITE_HOST=0.0.0.0 npm run dev
```

```sh
# 使用 .env 文件（Node 内置环境变量加载）
node --env-file=.env scripts/dev.mjs
```

- Vite 默认端口为 `3310`（`VITE_PORT`），网关保持 `127.0.0.1:3308`，因此开发模式下局域网只需能访问 `3310` 端口。
- 在 iPad / 手机上打开 `http://<工作站局域网IP>:3310`。请直接使用 IP（例如 `192.168.1.20`）：Vite 默认允许 IP 访问，自定义域名则可能需要配置 Vite 的 `server.allowedHosts`（本仓库未设置）。
- 由于由 Vite 在服务端代理请求，网关本身仍可只绑定 `127.0.0.1`。

### 方案 B —— 生产单端口

先构建，再把网关绑定到所有网卡（或指定局域网 IP），并开启真实生成：

```sh
npm run build
# PowerShell
$env:STAGEDESK_HOST = '0.0.0.0'
$env:AIGC_ALLOW_GENERATE = '1'
npm start
# 或：node --env-file=.env server/server.mjs
```

在 iPad / 手机上打开 `http://<工作站局域网IP>:3308`。网关在同一端口提供构建后的 `web/dist` 与 API。

**暴露风险提示：** 此模式下，局域网内任何能访问 `3308` 的人都可以读取资产、修改画布、提交任务。请仅在可信私有网络中使用，并把防火墙规则限制在本地子网。

Windows 防火墙示例（以管理员身份运行 PowerShell；若使用开发服务器请把端口改为 `3310`）：

```powershell
New-NetFirewallRule -DisplayName "StageDesk LAN 3308" `
  -Direction Inbound -Protocol TCP -LocalPort 3308 `
  -Profile Private -Action Allow -RemoteAddress LocalSubnet
```

除非另有明确原因，请让 ComfyUI 继续只监听 `127.0.0.1:8188`；工作台客户端不需要直接访问 ComfyUI。Windows 可用 `ipconfig`、macOS 可用 `ipconfig getifaddr en0` 查看局域网地址。

### PWA、iPad Safari 与移动端交互

- **添加到主屏幕：** 在 iPad / iPhone Safari 打开页面，点分享 → **添加到主屏幕**。`web/index.html` 包含 `apple-mobile-web-app-capable`、`apple-mobile-web-app-status-bar-style=black-translucent`、`viewport-fit=cover` 与应用图标；`web/public/manifest.webmanifest` 声明 `display: standalone`、`id: stagedesk-studio-v1`、主题色 `#0b0e14` 以及 192 / 512 图标。
- **只在线运行：** `web/public/sw.js` 刻意只是一个清理脚本：它注销旧 Service Worker、删除旧的 `stagedesk-*` 缓存，然后把请求直接交给网络，避免 iPadOS 独立 PWA 卡在旧缓存或鉴权重定向上。工作台没有离线生成或离线界面缓存模式。
- **画布手势：** 无限画布在应用层处理指针与双指缩放（`pinchViewport`，缩放范围限制在 `0.25–2`）。由于 iPad Safari 会忽略 `user-scalable=no`，`installPinchZoomBlock()` 会在捕获阶段拦截页面级双指缩放；单指滚动与鼠标滚轮在未被画布消费的区域仍可用。
- **移动端界面：** 工作台会切换到专门的移动端样式与底部面板（设置、模型选择、参数、参考图、蒙版编辑器），并适配安全区。3D 舞台视口使用 WebGL2；不支持 WebGL2 的设备会显示降级提示而不是空白画布。
- **保存媒体：** StageDesk 保存的是**原始资产字节**，不是截图或缩略图。
  - 桌面端通过 blob URL 下载原文件（非安全上下文时回退到附件路由）。
  - iOS 在 **HTTPS**（安全上下文）下会带着原始文件打开系统分享面板，可选择“存储图像 / 视频”；在微信内置浏览器或无法分享时会打开完整预览并提示长按保存。
  - 普通 **HTTP 局域网**（非安全上下文）下 Web Share API 不可用，按钮会回退到附件路由 `/api/assets/<asset_id>/file?download=1&filename=...` 或长按预览。若需要 iOS 系统分享面板，请通过 HTTPS 提供工作台（见 §2）。
  - 文件扩展名取自真实资产类型；没有真实文件名时回退为 `YYYYMMDD-HHmm_<asset_id[0..8]>.<ext>`。

## 2. 通过鉴权代理进行公网远程访问

### 2.1 拓扑与启动

```text
浏览器 ──HTTPS──▶ TLS 反向代理 / frp（公网）──HTTP──▶ remote-workbench-proxy（127.0.0.1:3311）
                                                      ├── 提供 web/dist
                                                      └── 代理 /api、/health ──▶ 网关（127.0.0.1:3308）
```

远程代理与 StageDesk 运行在同一工作站上，只监听 `127.0.0.1:3311`，要求密码会话，并把 API 流量转发到回环上游。它**不**终止 TLS，也**不**启动隧道；HTTPS 由 frp 或反向代理提供。

初始化并启动（先构建前端，确保存在 `web/dist`）：

```sh
npm run build
node scripts/remote-workbench-proxy.mjs --init   # 仅生成凭据与状态文件
node scripts/remote-workbench-proxy.mjs          # 监听 127.0.0.1:3311
```

`--init` 会创建 `data/state/remote-access.json`（可用 `REMOTE_PROXY_STATE_FILE` 改路径），内容包括：

- `password` —— 随机 16 位密码，按 4 组 4 位显示（如 `xxxx-xxxx-xxxx-xxxx`）；登录时从该文件读取。它以明文保存，POSIX 下文件权限为 `0600`。
- `cookieSecret` —— 32 字节随机数（64 位十六进制），用于派生会话签名密钥。
- `frpToken` —— 32 字节随机数（64 位十六进制）。代理本身不使用它，是生成出来供你复制到 frp 配置的令牌。
- `subdomain`（可由 `REMOTE_PROXY_SUBDOMAIN` 指定，默认 `stage.example.com`）、`vpsHost`（可由 `REMOTE_PROXY_VPS_HOST` 指定，默认 `203.0.113.10`）、`frpServerPort`（`7000`）与 `httpsPort`（`8443`）—— 保存在状态文件中的参考值，代理不会据此自动生成 frpc / frps 配置。

相关环境变量：

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `REMOTE_PROXY_PORT` | `3311` | 本地代理监听端口（始终只绑定 `127.0.0.1`）。 |
| `REMOTE_PROXY_UPSTREAM` | `http://127.0.0.1:3308` | 网关源站；必须是回环 HTTP，不能带凭据或路径。 |
| `REMOTE_PROXY_DIST_DIR` | `<仓库>/web/dist` | 代理提供的前端构建目录。 |
| `REMOTE_PROXY_STATE_FILE` | `<data>/state/remote-access.json` | 凭据 / 状态文件。 |
| `REMOTE_PROXY_SUBDOMAIN` / `REMOTE_PROXY_VPS_HOST` | `stage.example.com` / `203.0.113.10` | 首次初始化写入状态文件的默认值。 |
| `REMOTE_PROXY_ACCESS_LOG` | 开启 | 设为 `0` 可关闭逐请求访问日志。 |

对外发布前，先确认网关健康检查 `GET /health`（默认 `http://127.0.0.1:3308/health`）正常。

### 2.2 登录与退出

- 打开你的 HTTPS 地址（例如 `https://stage.example.com:8443/`）。未登录的页面请求会重定向到 `/_remote/login?next=<path>`。
- 输入 `data/state/remote-access.json` 中的密码。成功后代理写入 `stagedesk_remote_auth`，并在确认 `next` 是站内绝对路径后跳转。
- 通过 `POST /_remote/logout`（同源表单或请求）退出；Cookie 会被清除并回到登录页。删除状态文件后，下次启动会生成新的 `cookieSecret`，所有旧会话 Cookie 随即失效。

### 2.3 安全机制（已在 `scripts/remote-workbench-proxy.mjs` 中核对）

| 机制 | 行为 |
| --- | --- |
| 上游限制 | `REMOTE_PROXY_UPSTREAM` 必须是 `http://127.0.0.1:<端口>/`，不允许用户名、密码、路径、查询串或哈希；代理自身也只监听 `127.0.0.1`。 |
| 密码登录 | `POST /_remote/login` 接受 `application/x-www-form-urlencoded` 或 `application/json`，请求体上限 8 KB，使用 `timingSafeEqual` 比较 SHA-256 摘要。 |
| 登录限流 | 同一 IP 在 15 分钟内失败 10 次后返回 HTTP 429 与 `Retry-After`，直到窗口过期。客户端 IP 取 `X-Forwarded-For` 中第一个合法 IP，否则取套接字地址；只应信任由你控制的代理传入的该头。 |
| 会话 Cookie | `stagedesk_remote_auth` 使用由 `cookieSecret` 与密码哈希派生的密钥做 HMAC-SHA256 签名，内容含过期时间戳与随机数，有效期 30 天，属性为 `HttpOnly; SameSite=Lax; Path=/`；当存在 `X-Forwarded-Proto: https` 时附加 `Secure`。 |
| CSRF / 来源检查 | 拒绝 `Sec-Fetch-Site: cross-site`。存在 `Origin` 时必须与 `Host` 或 `X-Forwarded-Host`（结合转发协议）一致；登录、退出、非读取类 API 请求与 WebSocket 升级都受此检查约束。 |
| WebSocket 代理 | 升级请求必须已登录、同源、方法为 `GET`、路径以 `/api/` 开头、请求头为 `Upgrade: websocket` 且无请求体。网关的实时通道路径为 `/api/ws`。 |
| Cookie 隔离 | 转发到网关前会剥离代理自己的认证 Cookie，并过滤逐跳头。 |
| 路径与文件安全 | 静态服务只允许 `GET` / `HEAD`，拒绝 `.` / `..` 段、反斜杠 / 控制字符与非法 Windows 字符，解析真实路径并要求仍位于 `web/dist` 内；支持字节分片（`206` / `416`）。 |
| 缓存策略 | API 响应默认 `no-store`。只有 `/api/assets/<id>/(thumbnail\|poster\|file\|proxy)` 在 `GET` / `HEAD` 且不带 `download=1` 时才允许私有缓存（`Vary: Cookie`）；`download=1` 永不缓存。 |
| 公开 PWA 资源 | 仅 `/manifest.webmanifest`、`/icons/icon-192.png`、`/icons/icon-512.png` 免鉴权，便于安装 PWA；其余全部需要会话。 |
| 超时 | 登录请求体读取有 20 秒定时器；服务器设置 `requestTimeout: 0` 以免长上传、流式生成与视频传输被切断，请求头超时为 30 秒。 |

### 2.4 脱敏 frp 示例

下面是使用 `example.com` 与占位符的**配置模板**。请根据你的 frp 版本、端口、域名与证书路径调整。此方案中 frpc 运行在远程代理所在工作站，frps 运行在带公网 IP 的 VPS；TLS 由 `https2http` 插件使用你的证书终止，同时必须把“请求经 HTTPS 到达”的信息传给代理。

VPS 上的 `frps.toml`：

```toml
bindPort = 7000
auth.method = "token"
auth.token = "${FRP_TOKEN}"
vhostHTTPSPort = 8443
```

工作站上的 `frpc.toml`：

```toml
serverAddr = "203.0.113.10"
serverPort = 7000
auth.method = "token"
auth.token = "${FRP_TOKEN}"

[[proxies]]
name = "stagedesk-https"
type = "https"
customDomains = ["stage.example.com"]

[proxies.plugin]
type = "https2http"
localAddr = "127.0.0.1:3311"
crtPath = "/etc/stage/fullchain.pem"
keyPath = "/etc/stage/privkey.pem"
requestHeaders.set.x-forwarded-proto = "https"
```

说明：

- 把 `${FRP_TOKEN}` 替换为状态文件里的 `frpToken`（或你自己的强令牌），两端保持一致。
- 证书必须覆盖 `stage.example.com`；浏览器访问 `https://stage.example.com:8443/`（若防火墙 / 反向代理映射到 443 则使用 443）。
- 除非你同步调整 `Host` / `X-Forwarded-Host` 的预期，否则不要设置 `hostHeaderRewrite`；代理的同源检查会比较 `Origin` 与 `Host` 或 `X-Forwarded-Host`。
- 如果改用 VPS 上的 Caddy / Nginx 等反向代理而非 frp，请把流量转发到隧道 / 反代后的 `127.0.0.1:3311`，并确保传递 `X-Forwarded-Proto: https` 与 `X-Forwarded-Host`。Caddy 站点示例：`stage.example.com { reverse_proxy 127.0.0.1:3311 }`（Caddy 会自动申请 TLS 并设置转发头）。
- 公网只暴露 HTTPS 入口，不要在公网网卡上开放 `3308`、`3311` 或 `8188`。

### 2.5 加固清单

- 工作站上保持 `STAGEDESK_HOST=127.0.0.1` 与 `COMFYUI_URL=http://127.0.0.1:8188`，只有代理需要公网路径。
- 妥善保护 `data/state/remote-access.json`：它包含明文密码、Cookie 签名密钥与生成的令牌。如需备份请加密，绝不提交或分享。
- 在边缘强制 HTTPS，并确保 `X-Forwarded-Proto: https` 到达代理，以便 Cookie 获得 `Secure` 标记。
- 轮换凭据：停止代理，删除（或替换）状态文件后重新执行 `--init`；旧会话 Cookie 会失效。
- 定期查看访问日志；只有在你自己的反向代理已记录请求时才考虑设置 `REMOTE_PROXY_ACCESS_LOG=0`。
- 数据存放位置与漏洞报告方式见[安全说明](../SECURITY.zh.md)。

## 3. 已验证边界

- 远程代理的鉴权、限流、来源校验、路径、分片与 WebSocket 行为由 `scripts/test-remote-workbench-proxy.mjs` 覆盖，并随 `npm run test:server` 一起运行。
- 防火墙命令、`frpc.toml` / `frps.toml` 片段与 HTTPS 终止属于部署示例，不会被仓库测试执行；开放访问前请先在你自己的网络中验证。
- PWA 安装行为与 iOS 分享面板是否可用取决于浏览器与安全上下文，如上文所述。
