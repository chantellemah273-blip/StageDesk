import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { FFMPEG_BIN, DATA_DIR } from './runtime.mjs';
import { publicAsset } from './assets.mjs';
import { isManagedLocalLlm } from './gpu-lease.mjs';

const execute = promisify(execFile);
const fault = (status, code) => Object.assign(new Error(code), { status, code });

export async function planVideoChainPrompts(input, {
  qwenBaseUrl = process.env.QWEN_BASE_URL || 'http://127.0.0.1:8316/v1',
  qwenModel = process.env.QWEN_MODEL || 'qwen3.6', planTimeoutMs = 7000,
  ensureLocalLlm, onLocalLlmUsed, startTimeoutMs = 120_000
} = {}) {
  if (!input || typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 16000) throw fault(400, 'INVALID_CHAIN_PROMPT');
  const segments = Math.max(2, Math.min(8, Math.round(Number(input.segments) || 2)));
  const duration = Math.max(1, Math.min(7, Number(input.segment_duration_sec) || 5));
  const controller = new AbortController();
  let timer;
  let acquired = false;
  try {
    const base = qwenBaseUrl.replace(/\/$/, '');
    if (ensureLocalLlm && isManagedLocalLlm(base)) {
      const lease = await ensureLocalLlm({ timeoutMs: startTimeoutMs });
      if (lease?.acquired === false) return fallbackVideoChainPrompts(input.prompt, segments);
      acquired = true;
      qwenModel = lease?.served || qwenModel;
    }
    timer = setTimeout(() => controller.abort(), planTimeoutMs);
    // Like QwenProvider, resolve the served model: this host swaps models on one port.
    const catalog = await fetch(`${base}/models`, { signal: controller.signal });
    if (catalog.ok) qwenModel = (await catalog.json()).data?.[0]?.id || qwenModel;
    const response = await fetch(`${base}/chat/completions`, {
      method: 'POST', signal: controller.signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: qwenModel, temperature: 0.4, max_tokens: 800, stream: false,
        messages: [{ role: 'system', content: `Split the user's video description into exactly ${segments} sequential ${duration}-second storyboard prompts in the SAME LANGUAGE as the input. Every prompt must retain consistent subject appearance, clothing, lighting and environment anchors. Segment 1 establishes the opening beat. Segment k >= 2 explicitly continues from Segment k-1. Each subsequent segment explicitly continues seamlessly from the preceding segment's ending pose/state and advances ONLY the NEXT ${duration}-second action beat, NEVER repeating earlier beats. Do not restart the scene. Output ONLY strict JSON: {"prompts":["...","..."]}. No markdown or commentary.` }, { role: 'user', content: input.prompt }],
        chat_template_kwargs: { enable_thinking: false },
      }),
    });
    if (!response.ok) throw new Error('PLANNER_OFFLINE');
    const payload = await response.json();
    const content = (payload.choices?.[0]?.message?.content || '')
      .replace(/<think\b[^>]*>[\s\S]*?<\/think\s*>/gi, '')
      // Some Qwen responses omit the closing tag before the final JSON.
      .replace(/<think\b[^>]*>[\s\S]*?(?=\{\s*"prompts"\s*:|$)/gi, '')
      .trim();
    const { prompts } = JSON.parse(content || 'null') || {};
    if (!Array.isArray(prompts) || prompts.length !== segments || !prompts.every(p => typeof p === 'string' && p.trim() && p.length <= 16000)) throw new Error('INVALID_PLAN');
    return { ok: true, mode: 'llm', prompts: prompts.map(p => p.trim()) };
  } catch {
    return fallbackVideoChainPrompts(input.prompt, segments);
  } finally {
    clearTimeout(timer);
    if (acquired) onLocalLlmUsed?.();
  }
}

export function fallbackVideoChainPrompts(prompt, segments) {
  const text = prompt.trim(), chinese = /[\u3400-\u9fff]/u.test(text);
  const clauses = text.split(/然后|接着|最后|再(?=[\u3400-\u9fff])|[。，,.!?！？;；\n]+|\b(?:then|next|finally)\b/iu).map(s => s.trim()).filter(Boolean);
  const first = clauses[0] || text;
  const action = chinese ? /抬|走|跑|转|跳|拿|伸|挥|推|拉|坐|站|睁|闭|回头|举|微笑|开始|飞|打开/ : /\b(?:walks?|runs?|turns?|jumps?|raises?|lifts?|opens?|smiles?|starts?|moves?|reaches?|sits?)\b/i;
  const cut = first.search(action), anchor = cut > 0 ? first.slice(0, cut).trim() : first;
  return { ok: true, mode: 'fallback', prompts: Array.from({ length: segments }, (_, i) => {
    const from = Math.ceil(i * clauses.length / segments), to = Math.ceil((i + 1) * clauses.length / segments);
    const beat = clauses.slice(from, to).join(chinese ? '，' : ', ') || (chinese ? '沿当前动作自然推进，呈现下一瞬间的细微变化' : 'advance the current action naturally with subtle changes in the next moment');
    return chinese
      ? `主体与场景锚点：${anchor}；保持外貌、服装、光线与环境一致。${i ? '承接上一画面结束时的姿态与状态，无缝继续，不重复前段动作，' : '开场动作：'}${beat}`
      : `Subject and scene anchors: ${anchor}. Keep appearance, clothing, lighting and environment consistent. ${i ? 'Continuing smoothly from the previous frame and its ending pose/state, advance without repeating earlier beats: ' : 'Opening action: '}${beat}`;
  }) };
}
export const ffmpeg = args => execute(FFMPEG_BIN, ['-hide_banner', '-nostdin', ...args], { windowsHide: true, timeout: 300000, maxBuffer: 4 * 1024 * 1024 });

/** Generate a small first-frame JPEG without exposing a partial cache entry. */
export async function ensureVideoPoster(asset, { projectRoot = DATA_DIR } = {}) {
  if (!asset || asset.type !== 'video' || asset.missing) throw fault(404, 'VIDEO_ASSET_REQUIRED');
  return renderPreview(asset, projectRoot);
}

let thumbnailQueue = Promise.resolve();
const pendingThumbnails = new Map();

export function ensureImageThumbnail(asset, { projectRoot = DATA_DIR } = {}) {
  if (!asset || asset.type !== 'image' || asset.missing) throw fault(404, 'IMAGE_ASSET_REQUIRED');
  const key = path.join(projectRoot, asset.asset_id);
  if (pendingThumbnails.has(key)) return pendingThumbnails.get(key);
  // Limit concurrent decoders when a large canvas opens with an empty cache.
  const next = thumbnailQueue.then(() => renderPreview(asset, projectRoot));
  thumbnailQueue = next.catch(() => {});
  pendingThumbnails.set(key, next);
  return next.finally(() => pendingThumbnails.delete(key));
}

async function renderPreview(asset, projectRoot) {
  if (typeof asset.asset_id !== 'string' || !/^[\w-]{1,128}$/.test(asset.asset_id)) throw fault(400, 'INVALID_ASSET_ID');
  const source = await fs.stat(asset.path);
  if (!source.isFile()) throw fault(404, 'ASSET_FILE_MISSING');
  await fs.access(asset.path, fs.constants.R_OK);
  const safeId = asset.asset_id;
  const directory = path.join(projectRoot, 'cache', 'posters');
  const output = path.join(directory, `${safeId}.jpg`);
  const cached = await fs.stat(output).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (cached?.isFile() && cached.size > 0 && cached.mtimeMs >= source.mtimeMs) return output;
  await fs.mkdir(directory, { recursive: true });
  const temporary = path.join(directory, `${safeId}.${randomUUID()}.tmp.jpg`);
  try {
    const scale = asset.type === 'image'
      ? "scale='min(384,iw)':'min(384,ih)':force_original_aspect_ratio=decrease"
      : "scale='min(640,iw)':-2";
    await ffmpeg(['-y', '-i', asset.path, '-map', '0:v:0', '-an', '-vf', scale, '-frames:v', '1', '-q:v', '4', temporary]);
    if (!(await fs.stat(temporary)).size) throw fault(422, 'EMPTY_VIDEO_POSTER');
    await fs.rename(temporary, output);
    return output;
  } finally { await fs.unlink(temporary).catch(() => {}); }
}

export const isVideoProxyAssetId = id => typeof id === 'string' && /^[\w-]{1,128}$/.test(id);
const pendingProxies = new Map();
const proxyCleanups = new Map();
let proxyQueue = Promise.resolve();

async function proxyDirectory(projectRoot, create = false) {
  const cache = path.resolve(projectRoot, 'cache');
  const directory = path.join(cache, 'proxies');
  for (const dir of [cache, directory]) {
    if (create) await fs.mkdir(dir, { recursive: true });
    const stat = await fs.lstat(dir).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (!stat) return null;
    if (!stat.isDirectory()) throw fault(500, 'INVALID_PROXY_DIRECTORY');
  }
  return directory;
}

export async function ensureVideoProxy(asset, { projectRoot = DATA_DIR } = {}) {
  if (!asset || asset.type !== 'video' || asset.missing) throw fault(404, 'VIDEO_ASSET_REQUIRED');
  if (!isVideoProxyAssetId(asset.asset_id)) throw fault(400, 'INVALID_ASSET_ID');
  const output = path.resolve(projectRoot, 'cache', 'proxies', `${asset.asset_id}.mp4`);
  while (proxyCleanups.has(output)) await proxyCleanups.get(output);
  const existing = pendingProxies.get(output);
  if (existing) return existing.promise;
  const job = { cancelled: false, promise: renderVideoProxy(asset, projectRoot, output, () => job.cancelled) };
  pendingProxies.set(output, job);
  try { return await job.promise; }
  finally { pendingProxies.delete(output); }
}

async function renderVideoProxy(asset, projectRoot, output, cancelled) {
  const source = await fs.stat(asset.path);
  if (!source.isFile()) throw fault(404, 'ASSET_FILE_MISSING');
  await proxyDirectory(projectRoot, true);
  const cached = await fs.lstat(output).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (cancelled()) throw fault(409, 'VIDEO_PROXY_CLEANED');
  if (cached?.isFile() && cached.size > 0 && cached.mtimeMs >= source.mtimeMs) return output;

  const next = proxyQueue.then(async () => {
    if (cancelled()) throw fault(409, 'VIDEO_PROXY_CLEANED');
    const temporary = path.join(path.dirname(output), `${asset.asset_id}.${randomUUID()}.tmp.mp4`);
    // Fit the long and short sides independently for both portrait and landscape.
    const scale = "scale='min(iw,if(gte(iw,ih),854,480))':'min(ih,if(gte(iw,ih),480,854))':force_original_aspect_ratio=decrease:force_divisible_by=2";
    try {
      await ffmpeg(['-y', '-i', asset.path, '-map', '0:v:0', '-map', '0:a:0?', '-vf', scale,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28', '-g', '15', '-keyint_min', '15',
        '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-movflags', '+faststart', temporary]);
      if (!(await fs.stat(temporary)).size) throw fault(422, 'EMPTY_VIDEO_PROXY');
      if (cancelled()) throw fault(409, 'VIDEO_PROXY_CLEANED');
      await fs.rename(temporary, output);
      return output;
    } finally { await unlinkProxy(temporary); }
  });
  proxyQueue = next.catch(() => {});
  return next;
}

async function unlinkProxy(file) {
  try { await fs.unlink(file); return 1; }
  catch (error) { if (error.code !== 'ENOENT') throw error; return 0; }
}

function removeVideoProxy(file, waitForTranscode) {
  if (proxyCleanups.has(file)) return proxyCleanups.get(file).then(() => 0);
  const pending = pendingProxies.get(file);
  if (pending && !waitForTranscode) return 0;
  if (pending) pending.cancelled = true;
  const cleanup = (async () => {
    if (pending) await pending.promise.catch(() => {});
    return unlinkProxy(file);
  })().finally(() => proxyCleanups.delete(file));
  proxyCleanups.set(file, cleanup);
  return cleanup;
}

export async function cleanupVideoProxies(assetIds, { projectRoot = DATA_DIR, all = false } = {}) {
  if (assetIds !== undefined && (!Array.isArray(assetIds) || !assetIds.every(isVideoProxyAssetId))) {
    throw fault(400, 'INVALID_PROXY_ASSET_IDS');
  }
  const directory = await proxyDirectory(projectRoot);
  const rooted = path.resolve(projectRoot, 'cache', 'proxies');
  const files = new Set((assetIds ?? []).map(id => path.join(rooted, `${id}.mp4`)));
  if (all) {
    if (directory) {
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.mp4') && !entry.name.endsWith('.tmp.mp4')) files.add(path.join(directory, entry.name));
      }
    }
    for (const file of pendingProxies.keys()) if (path.dirname(file) === rooted) files.add(file);
  }
  const counts = await Promise.all([...files].map(file => removeVideoProxy(file, true)));
  if (all && directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.tmp.mp4')) continue;
      const id = entry.name.split('.')[0];
      if (!pendingProxies.has(path.join(directory, `${id}.mp4`))) counts.push(await unlinkProxy(path.join(directory, entry.name)));
    }
  }
  return { removed: counts.reduce((total, count) => total + count, 0) };
}

export async function cleanupStaleVideoProxies({ projectRoot = DATA_DIR, maxAgeMs = 30 * 60 * 1000 } = {}) {
  const directory = await proxyDirectory(projectRoot);
  if (!directory) return { removed: 0 };
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.mp4')) continue;
    const file = path.join(directory, entry.name);
    const output = path.join(directory, `${entry.name.split('.')[0]}.mp4`);
    const stat = await fs.lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (stat?.isFile() && stat.mtimeMs < cutoff && !pendingProxies.has(output)) removed += await removeVideoProxy(file, false);
  }
  return { removed };
}

// Use the bundled ffmpeg itself: imageio's distribution does not ship ffprobe.
export async function probeVideo(file) {
  let info;
  try { info = (await ffmpeg(['-i', file])).stderr; } catch (error) { info = error.stderr || ''; }
  const stream = info.split(/\r?\n/).find(line => /Stream .*Video:/.test(line));
  const size = stream?.match(/\b(\d{2,5})x(\d{2,5})\b/);
  const fps = Number(stream?.match(/([\d.]+) fps/)?.[1]);
  const time = info.match(/Duration: (\d+):(\d+):([\d.]+)/);
  if (!size || !fps || !time) throw fault(400, 'INVALID_VIDEO_STREAM');
  return { width: Number(size[1]), height: Number(size[2]), fps, duration: Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]), audio: /Stream .*Audio:/.test(info) };
}

async function readableVideo(index, id) {
  if (typeof id !== 'string' || !id.trim()) throw fault(400, 'INVALID_ASSET_ID');
  let asset;
  try { asset = await index.get(id, { withPath: true }); }
  catch (error) { throw fault(error.message === 'ASSET_NOT_FOUND' || error.code === 'ENOENT' ? 404 : error.status || 400, error.code || error.message); }
  if (asset.type !== 'video' || asset.missing) throw fault(400, 'VIDEO_ASSET_REQUIRED');
  await fs.access(asset.path);
  return asset;
}

export async function extractVideoLastFrame(index, id, { projectRoot = DATA_DIR } = {}) {
  const video = await readableVideo(index, id);
  const directory = path.join(projectRoot, 'inputs', 'mobile-uploads');
  await fs.mkdir(directory, { recursive: true });
  const output = path.join(directory, `last_frame_${randomUUID()}.png`);
  try {
    // Decode through EOF and overwrite the single PNG for every decoded frame.
    // No timestamp seek/rounding: the final write is strictly the final frame,
    // including very short clips and variable frame rates, with bounded memory.
    await ffmpeg(['-y', '-i', video.path, '-map', '0:v:0', '-an', '-fps_mode', 'passthrough', '-c:v', 'png', '-update', '1', output]);
    if (!(await fs.stat(output)).size) throw fault(422, 'EMPTY_LAST_FRAME');
    const assetId = await index.indexFile(output, { source: 'upload', source_scope: video.source_scope, workflow: 'mobile-upload', workflow_source: 'mobile_upload' }, 'mobile_upload');
    return publicAsset(await index.get(assetId));
  } catch (error) { await fs.unlink(output).catch(() => {}); throw error; }
}

export async function concatVideos(index, input, { projectRoot = DATA_DIR } = {}) {
  if (!input || !Array.isArray(input.asset_ids) || input.asset_ids.length < 2 || input.asset_ids.length > 32) throw fault(400, 'INVALID_VIDEO_CHAIN');
  if (input.canvas_id !== undefined && (typeof input.canvas_id !== 'string' || !/^[\w-]{1,64}$/.test(input.canvas_id))) throw fault(400, 'INVALID_CANVAS_ID');
  for (const key of ['canvas_title', 'prompt']) if (input[key] !== undefined && (typeof input[key] !== 'string' || input[key].length > (key === 'prompt' ? 16000 : 160))) throw fault(400, 'INVALID_CHAIN_METADATA');
  const videos = await Promise.all(input.asset_ids.map(id => readableVideo(index, id)));
  const probes = await Promise.all(videos.map(video => probeVideo(video.path)));
  const first = probes[0], width = Math.max(2, first.width - first.width % 2), height = Math.max(2, first.height - first.height % 2), fps = first.fps;
  const audio = probes.some(p => p.audio);
  const filters = videos.flatMap((_, i) => {
    const trimLeadingFrame = i > 0 && input.trim_first_frame !== false;
    const trim = trimLeadingFrame ? 'trim=start_frame=1,' : '';
    const video = `[${i}:v:0]${trim}setpts=PTS-STARTPTS,fps=${fps},scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[v${i}]`;
    if (!audio) return [video];
    const start = trimLeadingFrame ? 1 / probes[i].fps : 0;
    const duration = Math.max(.001, probes[i].duration - start);
    const source = probes[i].audio ? `[${i}:a:0]atrim=start=${start},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,apad` : 'anullsrc=r=48000:cl=stereo';
    return [video, `${source},atrim=duration=${duration}[a${i}]`];
  });
  filters.push(`${videos.map((_, i) => `[v${i}]${audio ? `[a${i}]` : ''}`).join('')}concat=n=${videos.length}:v=1:a=${audio ? 1 : 0}[v]${audio ? '[a]' : ''}`);
  const directory = path.join(projectRoot, 'outputs', 'AgentGateway');
  await fs.mkdir(directory, { recursive: true });
  const output = path.join(directory, `chain_${randomUUID()}.mp4`);
  try {
    await ffmpeg(['-y', ...videos.flatMap(v => ['-i', v.path]), '-filter_complex', filters.join(';'), '-map', '[v]', ...(audio ? ['-map', '[a]', '-c:a', 'aac'] : ['-an']), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', output]);
    const media = await probeVideo(output);
    const assetId = await index.indexFile(output, { ...media, source_scope: 'work', prompt: input.prompt || '', workflow: 'video-chain', workflow_source: 'video_chain' });
    // Record the completed local media operation through existing index APIs.
    // This supplies durable canvas origin/cascade ownership without scheduling a job.
    const jobId = randomUUID();
    // Other readers can only observe the completed record, never a queued task.
    index.db.exec('BEGIN IMMEDIATE');
    try {
      index.recordJob({ job_id: jobId, tool: 'concat_videos', input_asset_ids: input.asset_ids, request_payload: { ...input, source_surface: 'canvas' } });
      index.updateJob(jobId, { state: 'completed', output_asset_ids: [assetId], finished_at: new Date().toISOString() });
      index.db.exec('COMMIT');
    } catch (error) { index.db.exec('ROLLBACK'); throw error; }
    return { ...publicAsset(await index.get(assetId)), origin_type: 'canvas', origin_id: input.canvas_id || null, origin_title: input.canvas_title || '无限画布' };
  } catch (error) { await fs.unlink(output).catch(() => {}); throw error; }
}

export async function exportTimelineVideo(index, input, { projectRoot = DATA_DIR } = {}) {
  if (!Array.isArray(input?.clips) || input.clips.length < 1 || input.clips.length > 64
    || !input.clips.every(clip => clip && typeof clip.asset_id === 'string' && /^[\w-]{1,128}$/.test(clip.asset_id)
      && Number.isFinite(clip.trim_start) && Number.isFinite(clip.trim_end) && clip.trim_start >= 0 && clip.trim_end > clip.trim_start)) {
    throw fault(400, 'INVALID_TIMELINE_CLIPS');
  }
  const { canvas_id, canvas_title } = input;
  if (canvas_id !== undefined && (typeof canvas_id !== 'string' || !/^[\w-]{1,64}$/.test(canvas_id))) throw fault(400, 'INVALID_CANVAS_ID');
  if (canvas_title !== undefined && (typeof canvas_title !== 'string' || canvas_title.length > 160)) throw fault(400, 'INVALID_CHAIN_METADATA');

  const sources = new Map(), inputs = [];
  for (const { asset_id } of input.clips) {
    if (sources.has(asset_id)) continue;
    const { path: file } = await readableVideo(index, asset_id);
    const media = await probeVideo(file);
    if (media.duration <= 0) throw fault(400, 'INVALID_VIDEO_STREAM');
    sources.set(asset_id, { ...media, index: inputs.length / 2 });
    inputs.push('-i', file);
  }
  // Each unique source contributes one -i pair.
  const first = sources.values().next().value;
  const width = Math.max(2, first.width - first.width % 2), height = Math.max(2, first.height - first.height % 2);
  const audio = [...sources.values()].some(media => media.audio);
  const filters = input.clips.flatMap((clip, i) => {
    const source = sources.get(clip.asset_id), fi = source.index;
    const start = Math.min(clip.trim_start, Math.max(0, source.duration - .05));
    const end = Math.min(source.duration, Math.max(start + .05, clip.trim_end));
    const duration = Math.max(.05, end - start).toFixed(9);
    // Fixed decimal formatting also keeps very small times out of FFmpeg's
    // duration parser's scientific-notation edge cases.
    const range = `start=${start.toFixed(9)}:end=${end.toFixed(9)}`;
    // A sub-frame interval can start after the last decoded timestamp.
    // Retain the frame covering that interval while the audio keeps the exact trim.
    const subframe = Math.ceil(start * source.fps - 1e-7) >= Math.ceil(end * source.fps - 1e-7);
    const videoRange = subframe ? `start=${Math.max(0, Math.floor(start * source.fps) / source.fps - 1e-7).toFixed(9)}:end=${end.toFixed(9)}` : range;
    const video = `[${fi}:v:0]trim=${videoRange},setpts=PTS-STARTPTS,fps=${first.fps},scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[v${i}]`;
    if (!audio) return [video];
    const track = source.audio
      ? `[${fi}:a:0]atrim=${range},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,apad`
      : 'anullsrc=r=48000:cl=stereo';
    return [video, `${track},atrim=duration=${duration}[a${i}]`];
  });
  filters.push(`${input.clips.map((_, i) => `[v${i}]${audio ? `[a${i}]` : ''}`).join('')}concat=n=${input.clips.length}:v=1:a=${audio ? 1 : 0}[v]${audio ? '[a]' : ''}`);

  const directory = path.join(projectRoot, 'outputs', 'AgentGateway');
  await fs.mkdir(directory, { recursive: true });
  const fileId = randomUUID();
  const output = path.join(directory, `timeline_${fileId}.mp4`);
  const graph = path.join(directory, `.timeline_${fileId}.ffgraph`);
  let indexed = false;
  try {
    // A full 64-clip filter graph can exceed the Windows command-line limit.
    await fs.writeFile(graph, filters.join(';'), { flag: 'wx' });
    await ffmpeg(['-y', ...inputs, '-filter_complex_script', graph, '-map', '[v]',
      ...(audio ? ['-map', '[a]', '-c:a', 'aac'] : ['-an']), '-c:v', 'libx264', '-preset', 'veryfast',
      '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', output]);
    const media = await probeVideo(output);
    const assetId = await index.indexFile(output, { ...media, source_scope: 'work',
      prompt: canvas_title ? `剪辑导出 · ${canvas_title}` : '剪辑导出', workflow: 'canvas-timeline', workflow_source: 'canvas_timeline' });
    indexed = true;
    const jobId = randomUUID();
    index.db.exec('BEGIN IMMEDIATE');
    try {
      index.recordJob({ job_id: jobId, tool: 'export_timeline', input_asset_ids: [...sources.keys()],
        request_payload: { clips: input.clips.map(({ asset_id, trim_start, trim_end }) => ({ asset_id, trim_start, trim_end })),
          canvas_id, canvas_title, source_surface: 'canvas' } });
      index.updateJob(jobId, { state: 'completed', output_asset_ids: [assetId], finished_at: new Date().toISOString() });
      index.db.exec('COMMIT');
    } catch (error) { index.db.exec('ROLLBACK'); throw error; }
    return { ...publicAsset({ ...await index.get(assetId), audio: media.audio }),
      origin_type: 'canvas', origin_id: canvas_id || null, origin_title: canvas_title || '无限画布' };
  } finally {
    await fs.unlink(graph).catch(() => {});
    // Once indexed, leave the valid media available even if recording its job fails.
    if (!indexed) await fs.unlink(output).catch(() => {});
  }
}
