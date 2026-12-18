# StageDesk Security Notes

[简体中文](SECURITY.zh.md)

## Scope

StageDesk is a single-user application for one trusted operator running on their own machine. It is not a multi-tenant service and has no account system.

- **The gateway trusts anyone who can reach it.** By default it listens on `127.0.0.1:3308` (`STAGEDESK_HOST`). There is no login. HTTP and WebSocket requests with an Origin header must match the gateway host and port. Non-browser clients can omit this header, so this check provides no authentication. Anyone who can connect to the port can read assets, change canvases and submit jobs. Always keep `STAGEDESK_HOST=127.0.0.1` unless you deliberately accept LAN exposure.
- **ComfyUI is also unauthenticated.** StageDesk talks to ComfyUI at `COMFYUI_URL` (default `http://127.0.0.1:8188`). Do not expose port `3308` or port `8188` directly to the public internet.
- **Local processes run with your user permissions.** StageDesk spawns ComfyUI requests, FFmpeg/ffprobe, the optional Python media-metadata helper, the optional Qwen TTS worker and the canvas director's model calls. A configured AI director can create, update, rerun and cancel canvas nodes and queue GPU jobs according to its model output and the plan validator. Treat the workbench as trusted local automation, not a sandbox.
- **Prompts and selected media leave the machine only to the endpoints you configure.** The director sends task text, canvas snapshots and preview images to its configured OpenAI-compatible endpoint; ComfyUI stays local unless you point `COMFYUI_URL` elsewhere.

## Where data goes

| Entry point | Data and boundaries |
| --- | --- |
| AI director | Task text, canvas node metadata, project memory/journal excerpts, selected asset summaries and image previews are sent to the configured director endpoint (`base_url` in `data/state/canvas-agent-config.json`, or `DIRECTOR_BASE_URL` / `QWEN_BASE_URL`). API keys saved in the UI are stored in plaintext in that config file. |
| Local LLM provider | Chat context and selected asset metadata may be sent to `QWEN_BASE_URL` (default `http://127.0.0.1:8316/v1`). |
| ComfyUI | Prompts, reference/control assets, masks and workflow parameters are submitted to `COMFYUI_URL`. Uploaded inputs are staged under the data directory. |
| Local storage | `.env`, `config/*.local.json`, and everything under `data/` (SQLite index, canvases, outputs, inputs, cache, `state/` including director config and remote-access credentials) must be treated as private. They are Git-ignored by default. |
| Remote access | The optional remote proxy reads the built frontend and forwards `/api` and `/health` to a loopback upstream. Session cookies, passwords, tokens and login attempts stay on your host. |
| External links | StageDesk does not include telemetry or update checks. It only contacts endpoints you configure. |

## Remote access

Do not port-forward `3308` or `8188`. If you need access from another device or over the internet, use `scripts/remote-workbench-proxy.mjs` on `127.0.0.1:3311` **behind an HTTPS reverse proxy or tunnel**:

```sh
node scripts/remote-workbench-proxy.mjs --init   # creates data/state/remote-access.json
node scripts/remote-workbench-proxy.mjs          # listens on 127.0.0.1:3311
```

- The proxy requires a password login at `/_remote/login` (auto-generated on first initialization and stored in `data/state/remote-access.json`; override the path with `REMOTE_PROXY_STATE_FILE`).
- The session cookie (`stagedesk_remote_auth`) is HMAC-SHA256 signed, `HttpOnly`, `SameSite=Lax`, valid for 30 days, and gains `Secure` when the request carries `X-Forwarded-Proto: https`.
- Ten failed logins from one IP within 15 minutes trigger HTTP 429 with `Retry-After`. The login body is capped at 8 KB.
- State-changing requests and WebSocket upgrades are rejected when `Sec-Fetch-Site` is `cross-site` or the `Origin` does not match `Host` / `X-Forwarded-Host` (using the forwarded protocol).
- The auth cookie is stripped before requests are forwarded to the upstream gateway.
- Static file serving rejects path traversal, symlinks escaping `web/dist`, and invalid Windows path characters; media responses support byte ranges. Only `/manifest.webmanifest` and the two PWA icons are public without a session.
- The upstream must be loopback HTTP. The proxy itself does **not** terminate TLS, and it does not launch a tunnel; your HTTPS reverse proxy or frp/tunnel handles TLS. Only trust `X-Forwarded-For` / `X-Forwarded-Proto` from a proxy you control, because login rate limiting reads the first forwarded IP when present.

For LAN-only iPad/phone access, prefer a trusted private network and a firewall rule limited to your local subnet. See [Mobile, iPad & Remote Access](docs/MOBILE-IPAD-REMOTE.md) for concrete steps and sanitized frp examples.

## Never commit

Keep `.env`, `.env.*` (except `.env.example`), `config/*.local.json`, `data/`, model weights, LoRA files, databases, logs, generated media and screenshots containing private data out of Git. The repository `.gitignore` covers these paths, but check `git status` and `git diff --cached` before every commit.

## Reporting

If you see **Report a vulnerability** on the GitHub [Security page](https://github.com/chantellemah273-blip/StageDesk/security), submit privately through that entry point. If it is not available yet, please leave only "requesting private contact with the maintainers" and the contact information you are willing to make public in [Issues](https://github.com/chantellemah273-blip/StageDesk/issues), and wait until a private channel is established before describing the details.

Please include the affected version or commit, system environment, scope of impact, a minimized fictional reproduction, and a suggested fix. Do not submit keys, cookies, real sessions, full logs, private media, unredacted screenshots, local paths, or directly exploitable details. If credentials may have been exposed, revoke or rotate them immediately at the corresponding service.
