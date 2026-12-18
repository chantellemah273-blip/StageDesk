
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ensureImageThumbnail, ensureVideoPoster } from '../video-chain.mjs';
import { FFMPEG_BIN } from '../runtime.mjs';
import { complete, sanitizeAssistantReply } from './deepseek-client.mjs';
import { fail } from './memory-store.mjs';

const execute = promisify(execFile);
async function resizeVideoPreview(file) {
  const { stdout } = await execute(FFMPEG_BIN, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', file, '-frames:v', '1',
    '-vf', "scale='min(384,iw)':'min(384,ih)':force_original_aspect_ratio=decrease", '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1'],
  { encoding: 'buffer', windowsHide: true, timeout: 12000, maxBuffer: 1024 * 1024 });
  return stdout;
}
export async function previewPart(asset, options = {}) {
  const create = asset.type === 'video' ? options.videoPoster ?? ensureVideoPoster : options.imageThumbnail ?? ensureImageThumbnail;
  const file = await create(asset, options);
  const content = asset.type === 'video' ? await (options.resizeVideoPreview ?? resizeVideoPreview)(file) : await fs.readFile(file);
  if (!content.length || content.length > 1024 * 1024) throw fail(422, 'INVALID_DIRECTOR_PREVIEW', '素材缩略图不可用');
  return { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + content.toString('base64'), detail: 'low' } };
}

export async function captionAssetWithDeepSeek({ asset, config, options, fetchImpl, signal }) {
  const image = await previewPart(asset, options);
  const result = await complete({ ...config, model: 'deepseek-flash', reasoning_effort: 'none' }, [{
    role: 'user', content: [
      { type: 'text', text: '客观描述画面。用15至35个中文字说明可见主体、服装、场景、色调和景别，只输出一句注释。' }, image,
    ],
  }], { ...options, fetchImpl, signal, timeout: 25000, maxTokens: 180 });
  return sanitizeAssistantReply(result.content, { limit: 35 }).replace(/^[「“"《]+|[。！？\s」”"》]+$/g, '');
}

export function createCaptioner({ canvasStore, runner, configStore, openIndex, fetchImpl, previewOptions }) {
  const inflight = new Map();
  return async function caption(id, { node_ids = [], asset_ids = [] } = {}) {
    if (![node_ids, asset_ids].every(list => Array.isArray(list) && list.length <= 100 && list.every(value => typeof value === 'string'))) {
      throw fail(400, 'INVALID_CAPTION_TARGET', '视觉注释目标无效');
    }
    const config = await configStore.read();
    if (!config.vision_auto_caption || !config.api_key) return { updated: 0 };
    const doc = await canvasStore.load(id);
    const ids = new Set(node_ids), assets = new Set(asset_ids);
    const candidates = doc.nodes.flatMap(node => {
      if (ids.size && !ids.has(node.id) || ['user', 'agent', 'vision'].includes(node.noteSource)) return [];
      const available = [node.assetId, node.sourceAssetId, ...(node.batchAssetIds ?? [])].filter(Boolean);
      const asset = assets.size ? available.find(id => assets.has(id)) : available[0];
      return asset && (ids.size || assets.size) ? [{ node, asset }] : [];
    }).slice(0, 12);
    let updated = 0;
    for (const { node, asset } of candidates) {
      const key = id + '/' + node.id;
      if (inflight.has(key)) continue;
      const work = (async () => {
        const index = openIndex();
        let data;
        try { data = await index.get(asset, { touch: false, withPath: true }); }
        finally { index.close(); }
        const note = await captionAssetWithDeepSeek({ asset: data, config, options: previewOptions, fetchImpl });
        if (Array.from(note).length < 15) return;
        await runner.patch(id, draft => {
          const target = draft.nodes.find(n => n.id === node.id);
          if (!target || ['user', 'agent', 'vision'].includes(target.noteSource)
            || ![target.assetId, target.sourceAssetId, ...(target.batchAssetIds ?? [])].includes(asset)) return;
          Object.assign(target, { agentNote: note, noteSource: 'vision', noteUpdatedAt: new Date().toISOString(), agentRole: target.agentRole ?? 'upload' });
          updated++;
          return draft;
        }, 'vision_caption');
      })();
      inflight.set(key, work);
      try { await work; } catch { /* Background captions may be retried with the same target. */ }
      finally { inflight.delete(key); }
    }
    return { updated };
  };
}
