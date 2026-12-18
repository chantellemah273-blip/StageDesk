import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createRemoteProxyServer } from './remote-workbench-proxy.mjs';

const password = 'test-workbench-pass';
const cookieSecret = '3c'.repeat(32);
const cookieName = 'stagedesk_remote_auth';
const index = '<!doctype html><html><head><title>Remote app</title></head><body>App shell</body></html>';

async function listen(server, t) {
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(t, options = {}) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'stagedesk-remote-test-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const distDir = path.join(folder, 'dist');
  await Promise.all(['assets', 'fonts'].map(name => fs.mkdir(path.join(distDir, name), { recursive: true })));
  await Promise.all([
    fs.writeFile(path.join(distDir, 'index.html'), index),
    fs.writeFile(path.join(distDir, 'manifest.webmanifest'), '{"name":"Remote app"}'),
    fs.writeFile(path.join(distDir, 'assets', 'workbench.js'), 'void 0;'),
    fs.writeFile(path.join(distDir, 'fonts', 'workbench.woff2'), 'font'),
    fs.writeFile(path.join(distDir, 'preview.mp4'), '0123456789'),
    fs.writeFile(path.join(folder, 'outside.txt'), 'outside-dist'),
  ]);

  let finishStream;
  const upstreamServer = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://127.0.0.1');
    if (pathname === '/api/assets/timeline-proxy-cleanup' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' });
      res.end('{"ok":true,"removed":1}');
      return;
    }
    if (/^\/api\/assets\/(cached|uncached)\/(thumbnail|poster|file|proxy)$/.test(pathname)) {
      const partial = req.headers.range === 'bytes=2-5';
      res.setHeader('Cache-Control', pathname.includes('/uncached/') ? 'private, No-Store' : 'public, max-age=3600');
      if (partial) res.setHeader('Content-Range', 'bytes 2-5/10');
      res.writeHead(partial ? 206 : 200).end(partial ? '2345' : '0123456789');
      return;
    }
    if (req.url === '/api/media' && req.headers.range === 'bytes=2-5') {
      res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 2-5/10', 'Accept-Ranges': 'bytes' });
      return res.end('2345');
    }
    if (req.url === '/api/upload') {
      const hash = crypto.createHash('sha256');
      for await (const chunk of req) hash.update(chunk);
      res.setHeader('X-Upload-Type', req.headers['content-type']);
      return res.end(hash.digest('hex'));
    }
    if (req.url === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: first\n\n');
      finishStream = () => res.end('data: last\n\n');
      return;
    }
    if (['/api/health', '/api/canvases', '/health'].includes(pathname)) {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ ok: true, gatewayCookie: req.headers.cookie ?? null }));
    }
    res.writeHead(404).end();
  });
  upstreamServer.on('upgrade', (req, socket, head) => {
    assert.equal(req.url, '/api/ws?test=1');
    assert.equal(req.headers.cookie, undefined);
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let buffered = head;
    const readFrame = data => {
      buffered = Buffer.concat([buffered, data]);
      if (buffered.length < 6) return;
      const length = buffered[1] & 0x7f;
      if (buffered.length < 6 + length) return;
      const text = buffered.subarray(6, 6 + length).map((byte, i) => byte ^ buffered[2 + (i % 4)]);
      buffered = buffered.subarray(6 + length);
      socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
    };
    socket.on('data', readFrame);
    readFrame(Buffer.alloc(0));
  });
  const upstream = await listen(upstreamServer, t);
  const proxy = await listen(createRemoteProxyServer({ distDir, upstream, config: { cookieSecret, password }, ...options }), t);
  const request = (route, init = {}) => fetch(`${proxy}${route}`, { redirect: 'manual', ...init });
  const login = (fields = {}, headers = {}) => request('/_remote/login', {
    method: 'POST', headers, body: new URLSearchParams({ password, ...fields }),
  });
  return { proxy, distDir, request, login, finishStream: () => finishStream() };
}

function setCookie(response) {
  return response.headers.get('set-cookie');
}

function sessionCookie(response) {
  assert.equal(response.status, 303);
  return setCookie(response).split(';', 1)[0];
}

function clientFrame(text) {
  const bytes = Buffer.from(text);
  const mask = Buffer.from([4, 3, 2, 1]);
  return Buffer.concat([Buffer.from([0x81, 0x80 | bytes.length]), mask, bytes.map((byte, i) => byte ^ mask[i % 4])]);
}

async function upgrade(url, { cookie, origin, early = false } = {}) {
  const address = new URL(url);
  const socket = net.connect({ host: address.hostname, port: Number(address.port) });
  try {
    await once(socket, 'connect');
    const headers = [
      'GET /api/ws?test=1 HTTP/1.1', `Host: ${address.host}`, 'Connection: Upgrade', 'Upgrade: websocket',
      'Sec-WebSocket-Version: 13', `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`,
    ];
    if (cookie) headers.push(`Cookie: ${cookie}`);
    if (origin) headers.push(`Origin: ${origin}`);
    const request = Buffer.from(`${headers.join('\r\n')}\r\n\r\n`);
    socket.write(early ? Buffer.concat([request, clientFrame('first')]) : request);
    let response = Buffer.alloc(0);
    let sent = false;
    for await (const chunk of socket) {
      response = Buffer.concat([response, chunk]);
      const headerEnd = response.indexOf('\r\n\r\n');
      if (headerEnd === -1) continue;
      const status = response.toString('utf8', 0, headerEnd).split('\r\n', 1)[0];
      if (status !== 'HTTP/1.1 101 Switching Protocols') return { status };
      if (!sent) {
        socket.write(clientFrame('second'));
        sent = true;
      }
      const frames = response.subarray(headerEnd + 4);
      if (frames.length >= 15) return { status, frames };
    }
    assert.fail('WebSocket closed before its response');
  } finally { socket.destroy(); }
}

test('navigation redirects to the login page and the form is local and uncached', async t => {
  const { request } = await fixture(t);
  const navigation = await request('/');
  assert.equal(navigation.status, 302);
  assert.equal(navigation.headers.get('location'), '/_remote/login?next=%2F');
  const login = await request(navigation.headers.get('location'));
  assert.equal(login.status, 200);
  assert.equal(login.headers.get('cache-control'), 'no-store');
  assert.equal(login.headers.get('referrer-policy'), 'same-origin');
  assert.match(await login.text(), /<form method="post" action="\/_remote\/login">/);
});

test('anonymous API, health and non-navigation requests return JSON 401', async t => {
  const { request } = await fixture(t);
  for (const [route, method] of [['/api/health', 'GET'], ['/health', 'GET'], ['/canvas', 'POST']]) {
    const response = await request(route, { method });
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: 'UNAUTHORIZED' });
  }
});

test('anonymous WebSocket upgrade returns 401', { timeout: 5000 }, async t => {
  const { proxy } = await fixture(t);
  assert.deepEqual(await upgrade(proxy), { status: 'HTTP/1.1 401 Unauthorized' });
});

test('ten failed logins limit the first forwarded client IP for 15 minutes', async t => {
  let clock = Date.now();
  const { login } = await fixture(t, { now: () => clock });
  const headers = { 'X-Forwarded-For': '192.0.2.45, 198.51.100.7' };
  for (let count = 0; count < 10; count += 1) {
    const rejected = await login({ password: 'wrong' }, headers);
    assert.equal(rejected.status, 401);
    await rejected.text();
  }
  const limited = await login({}, { 'X-Forwarded-For': '192.0.2.45, 198.51.100.8' });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '900');
  await limited.text();
  assert.equal((await login({}, { 'X-Forwarded-For': '192.0.2.46' })).status, 303);
  clock += 15 * 60 * 1000;
  assert.equal((await login({}, headers)).status, 303);
});

test('login accepts JSON and keeps next on the same origin', async t => {
  const { request, login } = await fixture(t);
  for (const next of ['https://evil.com', '//evil.com', '/\\evil.com', '/%2f%2fevil.com', '/a/..//evil.com']) {
    const response = await login({ next });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), '/');
  }
  const response = await request('/_remote/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password, next: '/canvas?filter=a%20b#recent' }),
  });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), '/canvas?filter=a%20b#recent');
});

test('valid login unlocks the app shell, SPA routes and upstream health, and logout clears the cookie', async t => {
  const { request, login } = await fixture(t);
  const forwarded = {
    'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'stage.example.com:8443',
    Origin: 'https://stage.example.com:8443',
  };
  const response = await login({}, forwarded);
  assert.match(setCookie(response), /; HttpOnly; SameSite=Lax; Path=\/; Max-Age=2592000; Secure$/);
  const cookie = sessionCookie(response);
  for (const route of ['/', '/canvas', '/canvas/deep/link']) {
    const shell = await request(route, { headers: { cookie } });
    assert.equal(shell.status, 200);
    assert.equal(shell.headers.get('cache-control'), 'no-store, no-cache, must-revalidate');
    assert.match(await shell.text(), /<base href="\/">.*App shell/);
  }
  for (const route of ['/api/health', '/health']) {
    const api = await request(route, { headers: { cookie } });
    assert.equal(api.status, 200);
    assert.deepEqual(await api.json(), { ok: true, gatewayCookie: null });
  }
  const logout = await request('/_remote/logout', { method: 'POST', headers: { ...forwarded, cookie } });
  assert.equal(logout.status, 303);
  assert.equal(logout.headers.get('location'), '/_remote/login');
  assert.equal(setCookie(logout), `${cookieName}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Secure`);
  assert.equal((await request('/', { headers: { cookie: setCookie(logout).split(';', 1)[0] } })).status, 302);
});

test('a changed signature, expired cookie and cross-origin writes are rejected', async t => {
  let clock = Date.now();
  const { proxy, request, login } = await fixture(t, { now: () => clock });
  const cookie = sessionCookie(await login());
  const altered = cookie.slice(0, -1) + (cookie.endsWith('0') ? '1' : '0');
  assert.equal((await request('/api/health', { headers: { cookie: altered } })).status, 401);
  assert.equal((await request('/api/upload', {
    method: 'POST', headers: { cookie, Origin: 'https://evil.com' }, body: 'blocked',
  })).status, 403);
  assert.deepEqual(await upgrade(proxy, { cookie, origin: 'https://evil.com' }), { status: 'HTTP/1.1 403 Forbidden' });
  clock += 30 * 24 * 60 * 60 * 1000;
  assert.equal((await request('/api/health', { headers: { cookie } })).status, 401);
});

test('authenticated WebSocket relays upgrade head bytes and later frames in both directions', { timeout: 5000 }, async t => {
  const { proxy, login } = await fixture(t);
  const cookie = sessionCookie(await login());
  const { status, frames } = await upgrade(proxy, { cookie, origin: proxy, early: true });
  assert.equal(status, 'HTTP/1.1 101 Switching Protocols');
  assert.deepEqual(frames, Buffer.concat([Buffer.from([0x81, 5]), Buffer.from('first'), Buffer.from([0x81, 6]), Buffer.from('second')]));
});

test('static caching, byte ranges, missing assets and traversal stay within dist', async t => {
  const { proxy, request, login } = await fixture(t);
  const cookie = sessionCookie(await login());
  const get = (route, headers) => request(route, { headers: { cookie, ...headers } });
  const script = await get('/assets/workbench.js');
  assert.equal(script.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(script.headers.get('vary'), 'Cookie');
  assert.match(script.headers.get('content-type'), /^text\/javascript/);
  assert.equal(await script.text(), 'void 0;');
  const font = await get('/fonts/workbench.woff2');
  assert.equal(font.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(font.headers.get('content-type'), 'font/woff2');
  assert.equal(await font.text(), 'font');
  const manifest = await get('/manifest.webmanifest');
  assert.equal(manifest.headers.get('content-type'), 'application/manifest+json');
  assert.equal(manifest.headers.get('cache-control'), 'no-cache');
  await manifest.text();
  const part = await get('/preview.mp4', { Range: 'bytes=-3' });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 7-9/10');
  assert.equal(await part.text(), '789');
  assert.equal((await get('/preview.mp4', { Range: 'bytes=20-' })).status, 416);
  assert.equal((await get('/assets/missing.js')).status, 404);
  const status = await new Promise((resolve, reject) => {
    const request = http.get(proxy, { path: '/%2e%2e/outside.txt', headers: { cookie } }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    request.once('error', reject);
  });
  assert.equal(status, 400);
});

test('only authenticated successful GET and HEAD asset media can use private browser caching', async t => {
  const { request, login } = await fixture(t);
  const url = '/api/assets/cached';
  const anonymous = await request(url + '/thumbnail');
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get('cache-control'), 'no-store');
  const cookie = sessionCookie(await login());

  for (const [route, method, status, extraHeaders] of [
    [url + '/thumbnail', 'GET', 200],
    [url + '/poster', 'HEAD', 200],
    [url + '/file', 'GET', 200],
    [url + '/file', 'GET', 206, { Range: 'bytes=2-5' }],
    [url + '/proxy', 'GET', 200],
    [url + '/proxy', 'HEAD', 200],
    [url + '/proxy', 'GET', 206, { Range: 'bytes=2-5' }],
  ]) {
    const response = await request(route, { method, headers: { cookie, ...extraHeaders } });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), route.endsWith('/proxy') ? 'private, max-age=3600' : 'private, max-age=86400, immutable');
    assert.equal(response.headers.get('vary'), 'Cookie');
    if (status === 206) assert.equal(await response.text(), '2345');
    else await response.body?.cancel();
  }

  for (const [route, method, status] of [
    [url + '/file?download=1', 'GET', 200],
    [url + '/file?download=0&download=1', 'GET', 200],
    ['/api/assets/uncached/file', 'GET', 200],
    ['/api/assets/missing/thumbnail', 'GET', 404],
    [url + '/file', 'POST', 200],
    ['/api/assets/timeline-proxy-cleanup', 'POST', 200],
    ['/api/health', 'GET', 200],
    ['/api/canvases', 'GET', 200],
  ]) {
    const response = await request(route, { method, headers: { cookie } });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store', route);
    await response.body?.cancel();
  }
});

test('upstream media ranges, multipart bodies and incremental SSE flow through the proxy', { timeout: 5000 }, async t => {
  const { request, login, finishStream } = await fixture(t);
  const cookie = sessionCookie(await login());
  const media = await request('/api/media', { headers: { cookie, Range: 'bytes=2-5' } });
  assert.equal(media.status, 206);
  assert.equal(media.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(await media.text(), '2345');
  const uploaded = Buffer.concat([
    Buffer.from('--demo\r\nContent-Disposition: form-data; name="file"; filename="media.bin"\r\n\r\n'),
    crypto.randomBytes(512 * 1024), Buffer.from('\r\n--demo--\r\n'),
  ]);
  const type = 'multipart/form-data; boundary=demo';
  const upload = await request('/api/upload', { method: 'POST', headers: { cookie, 'Content-Type': type }, body: uploaded });
  assert.equal(upload.headers.get('x-upload-type'), type);
  assert.equal(await upload.text(), crypto.createHash('sha256').update(uploaded).digest('hex'));
  const stream = await request('/api/stream', { headers: { cookie } });
  assert.equal(stream.headers.get('content-type'), 'text/event-stream');
  const reader = stream.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: first\n\n');
  finishStream();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: last\n\n');
  assert.equal((await reader.read()).done, true);
});
