import '../server/env-loader.mjs';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, GATEWAY_PORT, isDirectRun } from '../server/runtime.mjs';

const root = path.resolve(import.meta.dirname, '..');
const stateFile = process.env.REMOTE_PROXY_STATE_FILE
  ? path.resolve(process.env.REMOTE_PROXY_STATE_FILE)
  : path.join(DATA_DIR, 'state', 'remote-access.json');
const loginPath = '/_remote/login';
const logoutPath = '/_remote/logout';
const cookieName = 'stagedesk_remote_auth';
const cookieAge = 30 * 24 * 60 * 60;
const loginWindow = 15 * 60 * 1000;
const loginLimit = 10;
const bodyLimit = 8192;
const hopHeaders = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
const mimeTypes = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.woff2': 'font/woff2', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon',
  '.mp4': 'video/mp4', '.webm': 'video/webm',
};

function loadConfig() {
  let existing;
  try {
    existing = JSON.parse(fs.readFileSync(stateFile, 'utf8').replace(/^\uFEFF/, ''));
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) throw new Error('Invalid config');
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Cannot read valid runtime remote-access.json');
  }

  const config = {
    ...existing,
    password: existing?.password ?? generatePassword(),
    cookieSecret: existing?.cookieSecret ?? crypto.randomBytes(32).toString('hex'),
    frpToken: existing?.frpToken ?? crypto.randomBytes(32).toString('hex'),
    subdomain: existing?.subdomain ?? process.env.REMOTE_PROXY_SUBDOMAIN ?? 'stage.example.com',
    vpsHost: existing?.vpsHost ?? process.env.REMOTE_PROXY_VPS_HOST ?? '203.0.113.10',
    frpServerPort: existing?.frpServerPort ?? 7000,
    httpsPort: existing?.httpsPort ?? 8443,
  };
  if (typeof config.password !== 'string' || !config.password ||
      !/^[\da-f]{64}$/i.test(config.cookieSecret) || !/^[\da-f]{64}$/i.test(config.frpToken)) {
    throw new Error('Invalid credentials in runtime remote-access.json');
  }
  if (existing && Object.keys(config).every(key => config[key] === existing[key])) return config;

  fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
  const temporary = `${stateFile}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    // Publish a complete config and let a concurrent initializer keep its own credentials.
    if (existing) fs.renameSync(temporary, stateFile);
    else fs.linkSync(temporary, stateFile);
    return config;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return loadConfig();
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function generatePassword() {
  const alphabet = '23456789abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ';
  return Array.from({ length: 4 }, () =>
    Array.from({ length: 4 }, () => alphabet[crypto.randomInt(alphabet.length)]).join('')).join('-');
}

function safeNext(value) {
  if (typeof value !== 'string' || value.length > 4096 || !value.startsWith('/')) return '/';
  try {
    const decoded = decodeURIComponent(value.split(/[?#]/, 1)[0]);
    if (value.startsWith('//') || decoded.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(decoded) ||
        /[\\\u0000-\u001f\u007f]/.test(value)) return '/';
    const origin = 'http://remote-workbench.invalid';
    const url = new URL(value, origin);
    if (url.origin === origin && !url.pathname.startsWith('//')) return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    // Malformed escapes are not valid redirect targets.
  }
  return '/';
}

function requestPath(url) {
  if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//')) return null;
  try {
    const pathname = decodeURIComponent(url.split('?', 1)[0]);
    if (pathname.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(pathname)) return null;
    if (pathname.split('/').some(segment => segment === '.' || segment === '..')) return null;
    return pathname;
  } catch {
    return null;
  }
}

function isApi(pathname) {
  return pathname === '/health' || pathname === '/api' || pathname.startsWith('/api/');
}

function digest(value) {
  return crypto.createHash('sha256').update(value).digest();
}

function secureRequest(req) {
  return req.headers['x-forwarded-proto'] === 'https';
}

function allowedOrigin(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  const proto = secureRequest(req) ? 'https' : 'http';
  const candidates = [req.headers.host, req.headers['x-forwarded-host']]
    .filter(Boolean)
    .map(value => String(value).split(',', 1)[0].trim());
  for (const host of candidates) {
    try {
      if (origin === new URL(`${proto}://${host}`).origin) return true;
    } catch {}
  }
  return false;
}

function serializeCookie(value, maxAge, secure) {
  return `${cookieName}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

function respond(res, status, headers, body) {
  res.writeHead(status, headers);
  res.end(body);
}

function json(res, status, error, headers) {
  respond(res, status, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json', ...headers },
    JSON.stringify({ error }));
}

function redirect(res, status, location, headers) {
  respond(res, status, { 'Cache-Control': 'no-store', Location: location, ...headers });
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

function loginPage(res, status, next, error = '', headers = {}) {
  respond(res, status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; manifest-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    ...headers,
  }, `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="dark"><meta name="theme-color" content="#0b0e14">
<meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="black-translucent"><meta name="apple-mobile-web-app-title" content="StageDesk">
<link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" href="/icons/icon-192.png"><title>StageDesk · 远程登录</title>
<style>
  *{box-sizing:border-box}body{margin:0;min-height:100svh;display:grid;place-items:center;padding:24px;
    background:radial-gradient(ellipse at 50% 10%,#16243b,#0b0e14 64%);color:#eff4ff;font:16px system-ui,sans-serif}
  main{width:min(100%,380px);padding:clamp(22px,6vw,34px);border:1px solid #2a394e;border-radius:20px;background:#111a28}
  h1{font-size:1.55rem;margin:0 0 26px}label{display:block;color:#bdcadb;margin-bottom:8px}
  input,button{width:100%;min-height:48px;border-radius:10px;font:inherit}input{padding:10px 12px;
    border:1px solid #40536d;background:#080f1a;color:inherit}button{margin-top:16px;border:0;background:#a5d5ff;
    color:#0b1727;font-weight:650;cursor:pointer}input:focus-visible,button:focus-visible{outline:2px solid #91d7ff;outline-offset:3px}
  p{color:#ffb7b7;margin:12px 0 0}
</style></head><body><main><h1>StageDesk 工作台</h1>
<form method="post" action="${loginPath}">
  <input type="hidden" name="next" value="${escapeHtml(next)}">
  <label for="password">远程访问密码</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required>
  ${error ? `<p role="alert">${error}</p>` : ''}
  <button type="submit">登录</button>
</form></main></body></html>`);
}

async function readLogin(req, type) {
  const chunks = [];
  let size = 0;
  if (Number(req.headers['content-length']) > bodyLimit) return null;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > bodyLimit) return null;
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString('utf8');
  if (type === 'application/json') {
    const parsed = JSON.parse(body);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid login body');
    return parsed;
  }
  return Object.fromEntries(new URLSearchParams(body));
}

function connectionTokens(headers) {
  return new Set((headers.connection ?? '').toLowerCase().split(',').map(token => token.trim()));
}

function forwardedHeaders(headers) {
  const connection = connectionTokens(headers);
  return Object.fromEntries(Object.entries(headers).filter(([name]) =>
    !hopHeaders.has(name) && !connection.has(name)));
}

function upstreamHeaders(req, upstream) {
  const headers = forwardedHeaders(req.headers);
  headers.host = upstream.host;
  if (headers.origin && allowedOrigin(req)) headers.origin = upstream.origin;
  // Keep the workbench access credential at the gate.
  if (headers.cookie) {
    headers.cookie = headers.cookie.split(';').map(value => value.trim())
      .filter(value => !value.startsWith(`${cookieName}=`)).join('; ');
    if (!headers.cookie) delete headers.cookie;
  }
  return headers;
}

function proxyHttp(req, res, upstream) {
  const url = new URL(req.url, upstream);
  const cacheableMedia = (req.method === 'GET' || req.method === 'HEAD') &&
    /^\/api\/assets\/[^/]+\/(?:thumbnail|poster|file|proxy)$/.test(url.pathname) &&
    !url.searchParams.has('download', '1');
  const outgoing = http.request(upstream, { method: req.method, path: req.url, headers: upstreamHeaders(req, upstream) }, incoming => {
    const headers = forwardedHeaders(incoming.headers);
    if (cacheableMedia && (incoming.statusCode === 200 || incoming.statusCode === 206) &&
        !/\bno-store\b/i.test(incoming.headers['cache-control'] ?? '')) {
      headers['cache-control'] = url.pathname.endsWith('/proxy') ? 'private, max-age=3600' : 'private, max-age=86400, immutable';
      headers.vary = 'Cookie';
    } else {
      headers['cache-control'] = 'no-store';
    }
    incoming.on('error', error => res.destroy(error));
    res.writeHead(incoming.statusCode, headers);
    incoming.pipe(res);
  });
  outgoing.on('error', () => {
    if (res.headersSent) res.destroy();
    else if (!res.destroyed) json(res, 502, 'GATEWAY_UNAVAILABLE');
  });
  req.on('error', () => outgoing.destroy());
  res.on('close', () => {
    if (!res.writableFinished) outgoing.destroy();
  });
  req.pipe(outgoing);
}

function rejectUpgrade(socket, status) {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`, () => socket.destroy());
}

function proxyUpgrade(req, socket, head, upstream) {
  const headers = { ...upstreamHeaders(req, upstream), connection: 'Upgrade', upgrade: 'websocket' };
  const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
  for (const [name, value] of Object.entries(headers)) {
    for (const item of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${item}`);
  }
  const backend = net.connect({ host: upstream.hostname, port: Number(upstream.port || 80) });
  let connected = false;
  socket.once('close', () => backend.destroy());
  socket.once('error', () => backend.destroy());
  backend.once('error', () => {
    if (connected) socket.destroy();
    else rejectUpgrade(socket, '502 Bad Gateway');
  });
  backend.once('connect', () => {
    connected = true;
    backend.write(`${lines.join('\r\n')}\r\n\r\n`, 'latin1');
    if (head.length) backend.write(head);
    socket.pipe(backend).pipe(socket);
  });
}

function contained(rootDir, candidate) {
  const relative = path.relative(rootDir, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function byteRange(value, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value ?? '');
  if (!match || (!match[1] && !match[2])) return undefined;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start >= size || start > end ? null : { start, end };
}

async function serveStatic(req, res, pathname, distDir) {
  if (!['GET', 'HEAD'].includes(req.method)) return json(res, 405, 'METHOD_NOT_ALLOWED', { Allow: 'GET, HEAD' });
  if (process.platform === 'win32' && /[:*?"<>|]|[. ](?:\/|$)/.test(pathname)) return json(res, 400, 'INVALID_PATH');

  const candidate = path.resolve(distDir, `.${pathname}`);
  if (!contained(distDir, candidate)) return json(res, 404, 'NOT_FOUND');
  const assets = pathname === '/assets' || pathname.startsWith('/assets/');
  const immutable = assets || pathname === '/fonts' || pathname.startsWith('/fonts/');
  let realFile;
  let stat;
  try {
    realFile = await fs.promises.realpath(candidate);
    if (!contained(distDir, realFile)) return json(res, 404, 'NOT_FOUND');
    stat = await fs.promises.stat(realFile);
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
  }

  const index = path.join(distDir, 'index.html');
  if (!stat?.isFile() || candidate === index) {
    if (assets) return json(res, 404, 'NOT_FOUND');
    const realIndex = await fs.promises.realpath(index);
    if (!contained(distDir, realIndex)) return json(res, 404, 'NOT_FOUND');
    const html = (await fs.promises.readFile(realIndex, 'utf8')).replace(/<head>/i, '<head><base href="/">');
    return respond(res, 200, {
      'Content-Type': mimeTypes['.html'], 'Content-Length': Buffer.byteLength(html),
      'Cache-Control': 'no-store, no-cache, must-revalidate', Vary: 'Cookie', 'X-Content-Type-Options': 'nosniff',
    }, req.method === 'HEAD' ? undefined : html);
  }

  const headers = {
    'Content-Type': mimeTypes[path.extname(candidate).toLowerCase()] ?? 'application/octet-stream',
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : pathname === '/sw.js' ? 'no-store' : 'no-cache',
    Vary: 'Cookie', 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff',
  };
  const range = req.method === 'GET' ? byteRange(req.headers.range, stat.size) : undefined;
  if (range === null) return respond(res, 416, { ...headers, 'Content-Range': `bytes */${stat.size}` });
  headers['Content-Length'] = stat.size;
  if (range) {
    headers['Content-Range'] = `bytes ${range.start}-${range.end}/${stat.size}`;
    headers['Content-Length'] = range.end - range.start + 1;
  }
  res.writeHead(range ? 206 : 200, headers);
  if (req.method === 'HEAD') return res.end();
  const file = fs.createReadStream(realFile, range);
  file.on('error', error => res.destroy(error));
  res.on('close', () => file.destroy());
  file.pipe(res);
}

export function createRemoteProxyServer(options = {}) {
  const config = options.config ?? loadConfig();
  const distDir = fs.realpathSync(options.distDir ?? (process.env.REMOTE_PROXY_DIST_DIR || path.join(root, 'web', 'dist')));
  const upstream = new URL(options.upstream ?? process.env.REMOTE_PROXY_UPSTREAM ?? `http://127.0.0.1:${GATEWAY_PORT}`);
  if (upstream.protocol !== 'http:' || upstream.hostname !== '127.0.0.1' || upstream.username || upstream.password ||
      upstream.pathname !== '/' || upstream.search || upstream.hash) throw new Error('Remote proxy upstream must be loopback HTTP');

  const now = options.now ?? Date.now;
  const passwordHash = digest(config.password);
  const sessionKey = crypto.createHmac('sha256', Buffer.from(config.cookieSecret, 'hex')).update(passwordHash).digest();
  const signature = payload => crypto.createHmac('sha256', sessionKey).update(payload).digest();
  const failureBuckets = new Map();
  let sweepAt = 0;

  function authenticated(req) {
    const cookie = req.headers.cookie?.split(';').map(value => value.trim())
      .find(value => value.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
    const match = /^(\d{10,11})\.([a-f0-9]{32})\.([a-f0-9]{64})$/.exec(cookie ?? '');
    if (!match || Number(match[1]) <= Math.floor(now() / 1000)) return false;
    return crypto.timingSafeEqual(signature(`${match[1]}.${match[2]}`), Buffer.from(match[3], 'hex'));
  }

  function clientIp(req) {
    const first = req.headers['x-forwarded-for']?.split(',')[0].trim();
    return first && net.isIP(first) ? first : req.socket.remoteAddress;
  }

  function rateLimited(ip, stamp) {
    if (stamp >= sweepAt) {
      for (const [address, bucket] of failureBuckets) {
        if (bucket.until <= stamp) failureBuckets.delete(address);
      }
      sweepAt = stamp + 30_000;
    }
    let bucket = failureBuckets.get(ip);
    if (bucket?.until <= stamp) {
      failureBuckets.delete(ip);
      bucket = undefined;
    }
    if (bucket?.count >= loginLimit) return Math.ceil((bucket.until - stamp) / 1000);
    if (!bucket && failureBuckets.size >= 4096) return 30;
    return 0;
  }

  async function login(req, res) {
    if (!allowedOrigin(req)) return json(res, 403, 'INVALID_ORIGIN');
    const type = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
    if (type !== 'application/x-www-form-urlencoded' && type !== 'application/json') {
      return json(res, 415, 'UNSUPPORTED_MEDIA_TYPE');
    }
    const ip = clientIp(req);
    const limited = retry => loginPage(res, 429, '/', '尝试次数过多，请稍后再试。', {
      'Retry-After': retry, Connection: 'close',
    });
    const wait = rateLimited(ip, now());
    if (wait) return limited(wait);

    let form;
    const bodyTimer = setTimeout(() => req.destroy(), 20_000);
    try { form = await readLogin(req, type); }
    catch { return json(res, 400, 'INVALID_LOGIN_BODY'); }
    finally { clearTimeout(bodyTimer); }
    if (form === null) return json(res, 413, 'LOGIN_BODY_TOO_LARGE', { Connection: 'close' });
    const stamp = now();
    const retry = rateLimited(ip, stamp);
    if (retry) return limited(retry);

    const next = safeNext(form.next);
    const submitted = typeof form.password === 'string' ? form.password : '';
    if (!crypto.timingSafeEqual(digest(submitted), passwordHash)) {
      const bucket = failureBuckets.get(ip) ?? { count: 0, until: stamp + loginWindow };
      bucket.count += 1;
      failureBuckets.set(ip, bucket);
      return loginPage(res, 401, next, '密码不正确。');
    }
    failureBuckets.delete(ip);
    const payload = `${Math.floor(stamp / 1000) + cookieAge}.${crypto.randomBytes(16).toString('hex')}`;
    const token = `${payload}.${signature(payload).toString('hex')}`;
    return redirect(res, 303, next, { 'Set-Cookie': serializeCookie(token, cookieAge, secureRequest(req)) });
  }

  async function handle(req, res) {
    const pathname = requestPath(req.url);
    if (!pathname) return json(res, 400, 'INVALID_PATH');
    if (pathname === loginPath) {
      if (req.method === 'GET') {
        const query = new URL(req.url, 'http://127.0.0.1').searchParams;
        return loginPage(res, 200, safeNext(query.get('next')));
      }
      if (req.method === 'POST') return login(req, res);
      return json(res, 405, 'METHOD_NOT_ALLOWED', { Allow: 'GET, POST' });
    }
    if (pathname === logoutPath && req.method === 'POST') {
      if (!allowedOrigin(req)) return json(res, 403, 'INVALID_ORIGIN');
      return redirect(res, 303, loginPath, { 'Set-Cookie': serializeCookie('', 0, secureRequest(req)) });
    }
    const api = isApi(pathname);
    const read = req.method === 'GET' || req.method === 'HEAD';
    const publicPwaAsset = read && (pathname === '/manifest.webmanifest' || pathname === '/icons/icon-192.png' || pathname === '/icons/icon-512.png');
    if (publicPwaAsset) return serveStatic(req, res, pathname, distDir);
    if (!authenticated(req)) {
      if (api || !read) return json(res, 401, 'UNAUTHORIZED');
      return redirect(res, 302, `${loginPath}?next=${encodeURIComponent(req.url)}`);
    }
    if (!read && !allowedOrigin(req)) return json(res, 403, 'INVALID_ORIGIN');
    if (api) return proxyHttp(req, res, upstream);
    return serveStatic(req, res, pathname, distDir);
  }

  // Gateway uploads and streamed generation can remain open for long periods.
  const server = http.createServer({ requestTimeout: 0, headersTimeout: 30_000 }, (req, res) => {
    const auth = authenticated(req) ? 1 : 0;
    res.on('finish', () => {
      if (process.env.REMOTE_PROXY_ACCESS_LOG !== '0' && !options.quiet) {
        const cleanPath = String(req.url || '').split('?', 1)[0];
        console.log(`[remote-proxy] ${req.method} ${cleanPath} -> ${res.statusCode} auth=${auth} origin=${req.headers.origin ?? '-'} sec=${req.headers['sec-fetch-site'] ?? '-'}`);
      }
    });
    handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else if (!res.destroyed) json(res, 500, 'REMOTE_PROXY_ERROR');
    });
  });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    if (!authenticated(req)) return rejectUpgrade(socket, '401 Unauthorized');
    if (!allowedOrigin(req)) return rejectUpgrade(socket, '403 Forbidden');
    const pathname = requestPath(req.url);
    if (!pathname?.startsWith('/api/') || req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket' ||
        req.headers['content-length'] !== undefined || req.headers['transfer-encoding'] !== undefined) {
      return rejectUpgrade(socket, '400 Bad Request');
    }
    return proxyUpgrade(req, socket, head, upstream);
  });
  return server;
}

if (isDirectRun(import.meta.url)) {
  try {
    if (process.argv.includes('--init')) {
      loadConfig();
    } else {
      const port = Number(process.env.REMOTE_PROXY_PORT ?? 3311);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid REMOTE_PROXY_PORT');
      const server = createRemoteProxyServer();
      server.on('error', error => {
        console.error(`Remote proxy could not listen (${error.code ?? 'ERROR'})`);
        process.exitCode = 1;
      });
      server.listen(port, '127.0.0.1', () => console.log(`Remote proxy listening on 127.0.0.1:${port}`));
    }
  } catch (error) {
    console.error(`Remote proxy startup failed (${error.code ?? 'CONFIGURATION_ERROR'})`);
    process.exitCode = 1;
  }
}
