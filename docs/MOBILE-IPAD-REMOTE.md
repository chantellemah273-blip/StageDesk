# Mobile, iPad & Remote Access

[简体中文](MOBILE-IPAD-REMOTE.zh.md) · [Back to Home](../README.md) · [Security Notes](../SECURITY.md) · [CrewDesk Integration](CREWDESK-INTEGRATION.md)

StageDesk ships one responsive workbench for desktop, phone and iPad, plus an optional authenticated proxy for access outside the local machine. This guide covers two scenarios:

1. **Trusted LAN** — your iPad or phone on the same Wi-Fi talks directly to your workstation.
2. **Public remote access** — the workbench is published through `scripts/remote-workbench-proxy.mjs` behind HTTPS (frp or a reverse proxy).

> [!IMPORTANT]
> The StageDesk gateway (`3308`) and ComfyUI (`8188`) have **no authentication**. Never expose either port directly to the internet. For remote access, bind the gateway to loopback and put the authenticated proxy in front of it over HTTPS.

## 1. LAN access from iPad or phone

### Option A — development mode (`npm run dev`)

Vite serves the UI on `3310` and proxies `/api` and `/health` to the gateway on `127.0.0.1:3308`.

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
# using an .env file (Node built-in env loader)
node --env-file=.env scripts/dev.mjs
```

- Default Vite port is `3310` (`VITE_PORT`); default gateway remains `127.0.0.1:3308`, so only port `3310` needs to be reachable from your LAN in dev mode.
- On the iPad/phone open `http://<workstation-LAN-IP>:3310`. Use the IP address (for example `192.168.1.20`); Vite's host check accepts IP addresses by default, while a custom hostname may require configuring Vite `server.allowedHosts` (not set in this repository).
- The gateway itself can stay bound to `127.0.0.1` because Vite proxies requests server-side.

### Option B — production single port

Build once, then bind the gateway to all interfaces (or to a specific LAN IP) with real generation enabled:

```sh
npm run build
# PowerShell
$env:STAGEDESK_HOST = '0.0.0.0'
$env:AIGC_ALLOW_GENERATE = '1'
npm start
# or: node --env-file=.env server/server.mjs
```

Open `http://<workstation-LAN-IP>:3308` on the iPad/phone. The gateway serves the built `web/dist` and the API on the same port.

**Exposure warning:** in this mode anyone on your network who can reach port `3308` can read assets, edit canvases and submit jobs. Use it only on a trusted private network, and limit the firewall rule to your local subnet.

Example Windows firewall rule (run PowerShell as administrator; adjust the port to `3310` if you use the dev server):

```powershell
New-NetFirewallRule -DisplayName "StageDesk LAN 3308" `
  -Direction Inbound -Protocol TCP -LocalPort 3308 `
  -Profile Private -Action Allow -RemoteAddress LocalSubnet
```

Keep ComfyUI on `127.0.0.1:8188` unless you have a separate reason to expose it; the workbench does not need LAN clients to reach ComfyUI directly. Find your LAN address with `ipconfig` on Windows or `ipconfig getifaddr en0` on macOS.

### PWA, iPad Safari and mobile interactions

- **Install to Home Screen:** in iPad/iPhone Safari open the site, tap Share → **Add to Home Screen**. `web/index.html` includes `apple-mobile-web-app-capable`, `apple-mobile-web-app-status-bar-style=black-translucent`, `viewport-fit=cover` and the app icon; `web/public/manifest.webmanifest` declares standalone display, `id: stagedesk-studio-v1`, theme `#0b0e14` and 192/512 icons.
- **Online-only by design:** `web/public/sw.js` is intentionally a cleanup shim. It unregisters legacy service workers and deletes old `stagedesk-*` caches, then passes fetches straight to the network so iPadOS standalone PWAs do not get stuck on stale caches or auth redirects. There is no offline generation or cached UI mode.
- **Canvas gestures:** the infinite canvas handles pointer and two-finger pinch gestures in application code (`pinchViewport`, zoom clamped to `0.25–2`). Page-level pinch zoom is blocked in capture phase by `installPinchZoomBlock()` because iPad Safari ignores `user-scalable=no`; one-finger scrolling and mouse wheel remain available where not consumed by the canvas.
- **Mobile layouts:** the workbench switches to dedicated mobile styles and bottom sheets (settings, model picker, parameter sheet, reference picker, mask editor) and respects safe-area insets. The 3D stage viewport uses WebGL2; devices without WebGL2 show the fallback state instead of a blank canvas.
- **Saving media:** StageDesk saves the **original asset bytes**, not a screenshot or thumbnail.
  - On desktop, the browser downloads the original via a blob URL (falling back to the attachment route when not a secure context).
  - On iOS **over HTTPS** (secure context), StageDesk opens the system share sheet with the original file so you can choose “Save Image/Video”. In WeChat's webview or when sharing is unavailable it opens a full preview with a long-press hint.
  - On plain **HTTP LAN** (not a secure context), the Web Share API is unavailable; the button falls back to the attachment route `/api/assets/<asset_id>/file?download=1&filename=...` or a long-press preview. If you want the iOS share sheet, serve the workbench over HTTPS (see §2).
  - Files keep their real extension from the asset type; when no real file name is known the fallback pattern is `YYYYMMDD-HHmm_<asset_id[0..8]>.<ext>`.

## 2. Public remote access through the authenticated proxy

### 2.1 Topology and startup

```text
Browser ──HTTPS──▶ TLS reverse proxy / frp (public) ──HTTP──▶ remote-workbench-proxy (127.0.0.1:3311)
                                                               ├── serves web/dist
                                                               └── proxies /api, /health ──▶ gateway (127.0.0.1:3308)
```

The remote proxy runs on the same workstation as StageDesk, listens only on `127.0.0.1:3311`, requires a password session, and forwards API traffic to a loopback upstream. It does **not** terminate TLS and does **not** launch a tunnel; frp or a reverse proxy provides HTTPS.

Initialize and start it (build the web UI first so `web/dist` exists):

```sh
npm run build
node scripts/remote-workbench-proxy.mjs --init   # generate credentials/state only
node scripts/remote-workbench-proxy.mjs          # listen on 127.0.0.1:3311
```

`--init` creates `data/state/remote-access.json` (override with `REMOTE_PROXY_STATE_FILE`) containing:

- `password` — a random 16-character password shown as four groups of four (for example `xxxx-xxxx-xxxx-xxxx`); read it from this file to log in. It is stored in plaintext, and the file is created with mode `0600` on POSIX.
- `cookieSecret` — 32 random bytes (64 hex chars) used to derive the session signing key.
- `frpToken` — 32 random bytes (64 hex chars). The proxy does not use it; it is a generated token you may copy into your frp configuration.
- `subdomain` (default `stage.example.com` from `REMOTE_PROXY_SUBDOMAIN`), `vpsHost` (default `203.0.113.10` from `REMOTE_PROXY_VPS_HOST`), `frpServerPort` (`7000`) and `httpsPort` (`8443`) — stored reference values for your tunnel setup; the proxy does not generate frpc/frps files from them.

Relevant environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `REMOTE_PROXY_PORT` | `3311` | Local proxy listen port (always on `127.0.0.1`). |
| `REMOTE_PROXY_UPSTREAM` | `http://127.0.0.1:3308` | Gateway origin. Must be loopback HTTP with no credentials/path. |
| `REMOTE_PROXY_DIST_DIR` | `<repo>/web/dist` | Built frontend directory served by the proxy. |
| `REMOTE_PROXY_STATE_FILE` | `<data>/state/remote-access.json` | Credential/state file. |
| `REMOTE_PROXY_SUBDOMAIN` / `REMOTE_PROXY_VPS_HOST` | `stage.example.com` / `203.0.113.10` | Defaults written into the state file on first initialization. |
| `REMOTE_PROXY_ACCESS_LOG` | enabled | Set to `0` to disable per-request access log lines. |

Check `GET /health` on the gateway (default `http://127.0.0.1:3308/health`) before exposing the proxy.

### 2.2 Signing in and signing out

- Open your HTTPS URL (for example `https://stage.example.com:8443/`). Unauthenticated page requests redirect to `/_remote/login?next=<path>`.
- Enter the password from `data/state/remote-access.json`. On success the proxy sets `stagedesk_remote_auth` and redirects to `next` after validating it is a local absolute path.
- Sign out with `POST /_remote/logout` (a same-origin form or request); the cookie is cleared and you return to the login page. Deleting the state file invalidates all existing cookies on the next start because a new `cookieSecret` is generated.

### 2.3 Security mechanisms (verified in `scripts/remote-workbench-proxy.mjs`)

| Mechanism | Behavior |
| --- | --- |
| Upstream restriction | `REMOTE_PROXY_UPSTREAM` must be `http://127.0.0.1:<port>/` with no username, password, path, query or hash. The proxy itself listens on `127.0.0.1` only. |
| Password login | `POST /_remote/login` accepts `application/x-www-form-urlencoded` or `application/json`, capped at 8 KB, compared with SHA-256 digests using `timingSafeEqual`. |
| Rate limiting | 10 failed logins from one IP within 15 minutes trigger HTTP 429 with `Retry-After` until the window expires. The client IP is the first valid IP in `X-Forwarded-For` or the socket address. Only trust this header from a proxy you control. |
| Session cookie | `stagedesk_remote_auth` is HMAC-SHA256 signed with a key derived from `cookieSecret` and the password hash; it carries an expiry timestamp and random nonce, expires after 30 days, and is set with `HttpOnly; SameSite=Lax; Path=/`. `Secure` is added when `X-Forwarded-Proto: https` is present. |
| CSRF / origin checks | Requests with `Sec-Fetch-Site: cross-site` are rejected. When `Origin` is present it must match `Host` or `X-Forwarded-Host` using the forwarded protocol; this applies to login, logout, non-read API requests and WebSocket upgrades. |
| WebSocket proxy | Upgrade requests require an authenticated session, same-origin, `GET`, path starting with `/api/`, and `Upgrade: websocket` with no body. The gateway's realtime socket is at `/api/ws`. |
| Cookie isolation | The proxy strips its own auth cookie before forwarding requests to the gateway; hop-by-hop headers are filtered. |
| Path and file safety | Static serving allows only `GET`/`HEAD`, rejects dot segments, backslashes/control characters and Windows-invalid characters, resolves real paths and requires them to stay inside `web/dist`. Byte-range requests (`206`/`416`) are supported. |
| Cache policy | API responses default to `no-store`. Only successful `GET`/`HEAD` responses for `/api/assets/<id>/(thumbnail\|poster\|file\|proxy)` without `download=1` may be cached privately (`Vary: Cookie`); `download=1` is never cached. |
| Public PWA assets | Only `/manifest.webmanifest`, `/icons/icon-192.png` and `/icons/icon-512.png` bypass authentication so the PWA can install. Everything else requires a session. |
| Timeouts | Login body read has a 20-second timer; the server sets `requestTimeout: 0` so long uploads, streamed generation and video transfers are not cut off, with a 30-second headers timeout. |

### 2.4 Sanitized frp example

The following is a **template** using `example.com` and placeholders. Adjust port numbers, paths and syntax to your frp version and certificate locations. In this design, frpc runs on the workstation next to the remote proxy, and frps runs on a VPS with a public IP; TLS is terminated by the `https2http` plugin using your certificate, and the forwarded request must tell the proxy it arrived over HTTPS.

`frps.toml` on the VPS:

```toml
bindPort = 7000
auth.method = "token"
auth.token = "${FRP_TOKEN}"
vhostHTTPSPort = 8443
```

`frpc.toml` on the workstation:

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

Notes:

- Replace `${FRP_TOKEN}` with the `frpToken` from your state file (or your own strong token), and keep the same token on both sides.
- The certificate files must cover `stage.example.com`. The browser should visit `https://stage.example.com:8443/` (or port 443 if your firewall/reverse proxy maps it).
- Do not set `hostHeaderRewrite` unless you also adjust `Host` / `X-Forwarded-Host` expectations; the proxy's same-origin check compares `Origin` with `Host` or `X-Forwarded-Host`.
- If you use a reverse proxy such as Caddy or Nginx on a VPS instead of frp, forward to the tunnel/reverse-proxied `127.0.0.1:3311` and make sure the proxy sends `X-Forwarded-Proto: https` and `X-Forwarded-Host`. Example Caddy site block: `stage.example.com { reverse_proxy 127.0.0.1:3311 }` (Caddy obtains TLS automatically and sets forwarded headers).
- Keep only the HTTPS endpoint public. Do not expose `3308`, `3311` or `8188` on the public interface.

### 2.5 Hardening checklist

- Keep `STAGEDESK_HOST=127.0.0.1` and `COMFYUI_URL=http://127.0.0.1:8188` on the workstation; only the proxy needs a public path.
- Protect `data/state/remote-access.json`: it contains the plaintext password, cookie signing secret and generated token. Back it up only encrypted; never commit or share it.
- Force HTTPS at the edge and make sure `X-Forwarded-Proto: https` reaches the proxy so cookies get the `Secure` flag.
- Rotate credentials by stopping the proxy, deleting (or replacing) the state file, and running `--init` again. Existing session cookies stop working.
- Review access logs; set `REMOTE_PROXY_ACCESS_LOG=0` only if your own reverse proxy already records requests.
- Follow the [Security Notes](../SECURITY.md) for data locations and vulnerability reporting.

## 3. Verified boundaries

- The remote proxy's auth, rate-limit, origin, path, range and WebSocket behavior is covered by `scripts/test-remote-workbench-proxy.mjs`, which runs as part of `npm run test:server`.
- Firewall rules, `frpc.toml` / `frps.toml` snippets and HTTPS termination are deployment examples and are not executed by the repository test suite. Verify them in your own network before opening access.
- PWA install behavior and iOS share-sheet availability depend on the browser and secure context as described above.
