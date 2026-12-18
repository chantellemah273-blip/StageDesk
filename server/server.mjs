import './env-loader.mjs';
import { acceptsOrigin } from './browser-origin.mjs';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ROOT, PROJECT_ROOT, DATA_DIR, STATE_DIR, OUTPUTS_DIR, INPUTS_DIR, CACHE_DIR,
  GATEWAY_PORT, GATEWAY_HOST, isDirectRun
} from './runtime.mjs';
import { AigcService, TOOLS, formatError, formatSuccess } from './aigc.mjs';
import { ASSET_TOOLS } from './assets.mjs';
import { WorkspaceStore } from './workspace-store.mjs';
import { CanvasStore } from './canvas-store.mjs';
import { createDefaultProviderRegistry } from './providers.mjs';
import { GatewayEventBus, GatewayWebSocketHub } from './gateway-events.mjs';
import { createStage2Router, createStage2ErrorHandler } from './stage2-router.mjs';
import { cleanupStaleVideoProxies } from './video-chain.mjs';
import { GpuLeaseManager } from './gpu-lease.mjs';

const DIST_DIR = path.join(PROJECT_ROOT, 'web', 'dist');
const DIST_INDEX = path.join(DIST_DIR, 'index.html');
const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wasm': 'application/wasm',
};

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (!body.trim()) return resolve({});
      try { resolve(JSON.parse(body)); }
      catch (e) { reject(new Error('INVALID_JSON_BODY')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization'
  });
  res.end(JSON.stringify(data));
}

function insideDir(rootDir, candidate) {
  const relative = path.relative(rootDir, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Serve the built single-page app when `web/dist/index.html` exists. */
function tryServeStatic(req, res, pathname) {
  if (!['GET', 'HEAD'].includes(req.method)) return false;
  if (pathname.startsWith('/api/') || pathname === '/api' || pathname === '/health') return false;
  if (!fs.existsSync(DIST_INDEX)) return false;
  let decoded;
  try { decoded = decodeURIComponent(pathname); }
  catch { return false; }
  let candidate = path.resolve(DIST_DIR, `.${decoded}`);
  if (!insideDir(DIST_DIR, candidate)) return false;
  let stat = null;
  try { stat = fs.statSync(candidate); } catch {}
  if (!stat || !stat.isFile()) {
    // SPA fallback for client-side routes (never for missing asset files).
    if (path.extname(decoded)) return false;
    candidate = DIST_INDEX;
    try { stat = fs.statSync(candidate); } catch { return false; }
  }
  const headers = {
    'Content-Type': STATIC_MIME[path.extname(candidate).toLowerCase()] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    'X-Content-Type-Options': 'nosniff'
  };
  res.writeHead(200, headers);
  if (req.method === 'HEAD') { res.end(); return true; }
  const stream = fs.createReadStream(candidate);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
  return true;
}

/**
 * Flush the SQLite write-ahead log into the main database on a clean exit.
 * Best-effort: a failure here must never prevent the process from exiting.
 */
function checkpointDatabase(dbFile) {
  return new Promise(resolve => {
    try {
      const db = new DatabaseSync(dbFile);
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } finally {
        db.close();
      }
    } catch (_) {
      // ignore: shutdown must stay reliable
    }
    resolve();
  });
}

export function createGateway(options = {}) {
  const port = Number(options.port ?? process.env.STAGEDESK_PORT ?? process.env.GATEWAY_PORT ?? GATEWAY_PORT);
  const host = options.host ?? GATEWAY_HOST;
  const dbFile = options.dbFile || process.env.AIGC_DB_FILE || path.join(STATE_DIR, 'assets.sqlite');
  const runId = options.runId || process.env.AIGC_RUN_ID || '00000000-0000-0000-0000-000000000001';
  const runDir = options.runDir || path.join(STATE_DIR, 'runs', runId);
  const live = options.live ?? (process.env.AIGC_ALLOW_GENERATE === '1');

  // With explicit dbFile/runDir (tests, embeddings) keep side effects inside
  // those directories; only the default runtime layout touches DATA_DIR.
  const defaultLayout = !options.dbFile && !options.runDir
    && !process.env.AIGC_DB_FILE && !process.env.AIGC_RUN_ID;
  const dirs = new Set([path.dirname(dbFile), runDir]);
  if (defaultLayout) for (const dir of [DATA_DIR, STATE_DIR, OUTPUTS_DIR, INPUTS_DIR, CACHE_DIR]) dirs.add(dir);
  for (const dir of dirs) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  }

  const store = new WorkspaceStore(dbFile);
  const events = new GatewayEventBus();
  const gpuLease = options.gpuLease ?? new GpuLeaseManager({
    freeComfy: signal => aigcSvc.api('/free', { unload_models: true, free_memory: true }, signal),
    isGpuBusy: async () => {
      const hasActiveGpuJob = () => aigcSvc.activeGpuRows().some(job => job.type !== 'mux_video_audio');
      return hasActiveGpuJob() || await aigcSvc.isGpuBusy(AbortSignal.timeout(1500)) || hasActiveGpuJob();
    }
  });

  const relayAigcEvent = evt => {
    const allowed = new Set([
      'job.queued', 'job.running', 'job.completed', 'job.failed', 'job.cancelled',
      'asset.created', 'tool.started', 'tool.completed', 'tool.failed'
    ]);
    if (!evt?.type || !allowed.has(evt.type)) return;
    events.publish(evt.type, {
      workspace_id: evt.workspace_id || null,
      conversation_id: evt.conversation_id || null,
      job_id: evt.job_id || null,
      asset_id: evt.asset_id || null,
      provider: evt.provider || null,
      data: {
        status: evt.status || null,
        tool: evt.tool || null,
        tool_call_id: evt.tool_call_id || null,
        session_id: evt.session_id || null,
        error: evt.error || null,
        source_scope: evt.source_scope || null
      }
    });
  };

  const aigcSvc = new AigcService(runDir, {
    live, dbFile, onEvent: relayAigcEvent, gpuLease,
    ...(options.comfyUrl ? { comfyUrl: options.comfyUrl } : {})
  });
  const providers = createDefaultProviderRegistry({
    qwen: {
      mode: options.qwenMode || process.env.QWEN_PROVIDER_MODE || 'auto',
      baseUrl: process.env.QWEN_BASE_URL || 'http://127.0.0.1:8316/v1',
      model: process.env.QWEN_MODEL || 'qwen3.6',
      tools: [...ASSET_TOOLS, ...TOOLS],
      toolExecutor: async (name, args, ctx = {}) => {
        const result = await aigcSvc.call(name, args, ctx);
        if (result?.job_id && ctx.workspace_id) {
          store.addActiveJob(ctx.workspace_id, result.job_id);
        }
        return result;
      }
    }
  });
  const canvasStore = options.canvasStore ?? new CanvasStore(
    options.canvasDir || (defaultLayout ? path.join(DATA_DIR, 'canvases') : path.join(path.dirname(dbFile), 'canvases')),
  );
  const stage2Route = createStage2Router({
    store, providers, events, aigcSvc, dbFile, gpuLease, canvasStore, ...options.stage2Options,
    videoChainOptions: { ...options.stage2Options?.videoChainOptions }
  });
  const handleStage2Error = createStage2ErrorHandler();

  const server = http.createServer(async (req, res) => {
    if (!acceptsOrigin(req.headers)) return sendJson(res, 403, { ok: false, error: 'INVALID_ORIGIN' });
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization'
      });
      return res.end();
    }

    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = url.pathname;

    try {
      // Stage 2: Shared Workspace, Multi-Provider and Mobile API contract.
      // It runs first so media paths are never leaked through legacy aliases.
      const stage2Handled = await stage2Route(req, res, url);
      if (stage2Handled !== false) return;

      // Health check
      if ((pathname === '/health' || pathname === '/api/health') && req.method === 'GET') {
        let comfyOk = false;
        try {
          const stats = await aigcSvc.api('/system_stats');
          comfyOk = !!stats;
        } catch (_) {}
        return sendJson(res, 200, formatSuccess({
          gateway: 'ok',
          product: 'StageDesk',
          instance_id: process.pid,
          workspace_store: 'ok',
          live_generation: live,
          comfyui: comfyOk ? 'healthy' : 'unreachable',
          gpu_lease: gpuLease?.status() ?? { owner: 'idle', llm_idle_ms: 0, llm_sleep_scheduled: false },
          port
        }));
      }

      // Stage 1 compatibility routes (kept unchanged where possible)
      if (pathname === '/api/models' && req.method === 'GET') {
        const m = await aigcSvc.models();
        return sendJson(res, 200, m);
      }

      if (pathname === '/api/tools' && req.method === 'GET') {
        return sendJson(res, 200, formatSuccess({ tools: TOOLS }));
      }

      if (pathname.startsWith('/api/tools/') && req.method === 'POST') {
        const toolName = pathname.slice('/api/tools/'.length);
        const args = await parseBody(req);
        const sessionId = req.headers['x-session-id'] || args.session_id || 'global';
        const result = await aigcSvc.call(toolName, args, { session_id: sessionId });
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      // Legacy job/asset routes normally handled by the Stage 2 router;
      // these aliases remain as a fallback only when Stage 2 routing is bypassed.
      if (pathname.match(/^\/api\/jobs\/([^/]+)$/) && req.method === 'GET') {
        const jobId = pathname.split('/')[3];
        const result = await aigcSvc.status(jobId);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (pathname.match(/^\/api\/jobs\/([^/]+)\/output$/) && req.method === 'GET') {
        const jobId = pathname.split('/')[3];
        const result = await aigcSvc.output(jobId);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (pathname.match(/^\/api\/jobs\/([^/]+)\/cancel$/) && req.method === 'POST') {
        const jobId = pathname.split('/')[3];
        console.log(`[INTERRUPT_AUDIT] Gateway cancel endpoint called | job_id: ${jobId} | client: ${req.socket?.remoteAddress || 'unknown'}`);
        const result = await aigcSvc.cancel(jobId);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (pathname.match(/^\/api\/assets\/lineage\/([^/]+)$/) && req.method === 'GET') {
        const assetId = pathname.split('/')[4];
        const result = await aigcSvc.lineage(assetId);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      // Production single-process mode: serve the built web app on this port.
      if (tryServeStatic(req, res, pathname)) return;

      sendJson(res, 404, formatError('NOT_FOUND', 'Route not found: ' + pathname));
    } catch (err) {
      return handleStage2Error(err, req, res);
    }
  });

  const wsHub = new GatewayWebSocketHub({ server, bus: events });
  wsHub.attach();

  async function listen() {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, resolve);
    });
    void cleanupStaleVideoProxies(options.stage2Options?.videoChainOptions).catch(error => {
      console.warn('[VIDEO_PROXY_STARTUP_CLEANUP_FAILED]', error.code || 'FAILED');
    });
    await aigcSvc.startScheduler();
    await stage2Route.canvasPipeline.start().catch(error => console.error('[CANVAS_PIPELINE_START]', error.code || 'FAILED'));
    void gpuLease?.reconcileStartup().catch(error => console.error('[GPU_STARTUP_RECONCILE_FAILED]', error.code || 'FAILED'));
    console.log(`StageDesk gateway listening on http://${host}:${port}`);
    return { port };
  }

  async function shutdown() {
    aigcSvc.stopScheduler();
    const llmShutdown = gpuLease?.shutdown().catch(error => console.error('[GPU_LEASE_SHUTDOWN_FAILED]', error.code || 'FAILED'));
    await stage2Route.canvasPipeline.close();
    wsHub.close();
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
    await llmShutdown;
    try { store.close(); } catch (_) {}
    await checkpointDatabase(dbFile);
    return { stopped: true };
  }

  return {
    server,
    listen,
    shutdown,
    store,
    events,
    providers,
    aigcSvc,
    wsHub,
    port,
    host,
    dbFile
  };
}

const isMain = isDirectRun(import.meta.url);
if (isMain) {
  const gateway = createGateway();
  await gateway.listen();
  let shutdown;
  const close = () => {
    shutdown ??= gateway.shutdown().catch(error => {
      console.error('[GATEWAY_SHUTDOWN_FAILED]', error.code || 'FAILED');
      process.exitCode = 1;
    });
  };
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
}
