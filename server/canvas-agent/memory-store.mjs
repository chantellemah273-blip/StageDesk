
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { normalizeRefCode } from './ref-codes.mjs';

export const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
export const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const LIMIT = 64 * 1024;
const invalid = () => fail(400, 'INVALID_MEMORY', '项目记忆格式无效');
const text = (value, max) => {
  if (typeof value !== 'string' || value.length > max) throw invalid();
  return value.trim();
};
const list = (value, max, fn) => {
  if (!Array.isArray(value) || value.length > max) throw invalid();
  return value.map(fn);
};
const ref = value => {
  const code = normalizeRefCode(value);
  if (!code) throw invalid();
  return code;
};
const keys = (value, allowed) => {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) throw invalid();
};
export const defaultMemory = id => ({
  version: 1, canvas_id: id, updated_at: '', premise: '',
  style_bible: { visual_style: '', default_aspect_ratio: '16:9', default_image_model: 'qwen21_stock_t2i', default_directive_id: null, default_loras: [], forbidden: [] },
  entities: [], milestones: [], director_notes: [],
});
export function mergeMemory(previous, patch, byAgent, refs) {
  keys(patch, Object.keys(previous));
  const memory = { ...previous };
  const skippedLocked = [];
  if ('premise' in patch) memory.premise = text(patch.premise, 4000);
  if ('style_bible' in patch) {
    keys(patch.style_bible, Object.keys(previous.style_bible));
    const style = { ...previous.style_bible, ...patch.style_bible };
    memory.style_bible = {
      visual_style: text(style.visual_style, 4000),
      default_aspect_ratio: text(style.default_aspect_ratio, 12),
      default_image_model: text(style.default_image_model, 100),
      default_directive_id: style.default_directive_id === null ? null : text(style.default_directive_id, 100),
      default_loras: list(style.default_loras, 8, value => {
        keys(value, ['id', 'strength']);
        if (!Number.isFinite(value.strength) || Math.abs(value.strength) > 4) throw invalid();
        return { id: text(value.id, 100), strength: value.strength };
      }),
      forbidden: list(style.forbidden, 100, word => text(word, 100)),
    };
  }
  if ('entities' in patch) {
    const previousById = new Map(previous.entities.map(entity => [entity.id, entity]));
    const found = new Set();
    memory.entities = list(patch.entities, 128, value => {
      keys(value, ['id', 'kind', 'name', 'anchors', 'ref_nodes', 'locked', 'voice_instruct', 'voice_anchor_ref']);
      const id = text(value.id, 100);
      if (!id || found.has(id)) throw invalid();
      found.add(id);
      const old = previousById.get(id);
      if (byAgent && old?.locked) {
        if (Object.keys(value).some(key => JSON.stringify(value[key]) !== JSON.stringify(old[key]))) skippedLocked.push(id);
        return old;
      }
      const merged = { ...old, ...value };
      if (!['character', 'scene', 'prop', 'other'].includes(merged.kind) || ('locked' in merged && typeof merged.locked !== 'boolean')) throw invalid();
      const anchor = merged.voice_anchor_ref == null ? null : ref(text(merged.voice_anchor_ref, 16));
      if (anchor && !anchor.startsWith('A')) throw invalid();
      return { id, kind: merged.kind, name: text(merged.name, 200), anchors: text(merged.anchors ?? '', 2500),
        ref_nodes: [...new Set(list(merged.ref_nodes ?? [], 32, ref))].filter(code => !refs || refs.has(code)),
        ...(merged.voice_instruct != null ? { voice_instruct: text(merged.voice_instruct, 400) } : {}),
        ...(anchor && (!refs || refs.has(anchor)) ? { voice_anchor_ref: anchor } : {}),
        locked: byAgent ? false : merged.locked === true };
    });
    if (byAgent) {
      for (const entity of previous.entities) if (!found.has(entity.id)) memory.entities.push(entity);
      if (memory.entities.length > 128) throw invalid();
    }
  }
  if ('milestones' in patch) memory.milestones = list(patch.milestones, 128, entry => {
    keys(entry, ['node_ref', 'label']);
    return { node_ref: ref(entry.node_ref), label: text(entry.label, 200) };
  }).filter(entry => !refs || refs.has(entry.node_ref));
  if ('director_notes' in patch) memory.director_notes = list(patch.director_notes, 128, entry => text(entry, 1000));
  memory.updated_at = new Date().toISOString();
  if (Buffer.byteLength(JSON.stringify(memory)) > LIMIT) throw fail(413, 'MEMORY_TOO_LARGE', '项目记忆超过 64 KB');
  return { memory, skippedLocked };
}

export async function writeJson(file, value, mode = 0o600) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode });
    for (let attempt = 0; ; attempt++) {
      try { await fs.rename(temporary, file); break; }
      catch (error) {
        if (attempt >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
        await new Promise(resolve => setTimeout(resolve, 15 * 2 ** attempt));
      }
    }
  } finally { await fs.unlink(temporary).catch(() => {}); }
}

export class MemoryStore {
  constructor(canvasStore) { this.canvasStore = canvasStore; }
  file(id) { return this.canvasStore.file(id).replace(/\.json$/, '.memory.json'); }
  async read(id) {
    const file = this.file(id);
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.size > LIMIT) throw invalid();
      return JSON.parse(await fs.readFile(file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return defaultMemory(id);
      throw error;
    }
  }
  async applyPatch(id, patch, { byAgent = true } = {}) {
    return this.canvasStore.serialize(id, async () => {
      const doc = await this.canvasStore.load(id);
      const result = mergeMemory(await this.read(id), patch, byAgent, new Set(doc.nodes.map(node => node.refCode)));
      await writeJson(this.file(id), result.memory);
      return result;
    });
  }
  async pruneDeletedRefs(id, deletedRefCodes) {
    if (!deletedRefCodes.length) return;
    const deleted = new Set(deletedRefCodes);
    const previous = await this.read(id);
    if (!previous.updated_at) return;
    const entities = previous.entities.map(entity => ({ ...entity, ref_nodes: entity.ref_nodes.filter(code => !deleted.has(code)),
      ...(deleted.has(entity.voice_anchor_ref) ? { voice_anchor_ref: undefined } : {}) }));
    const milestones = previous.milestones.filter(entry => !deleted.has(entry.node_ref));
    if (JSON.stringify([entities, milestones]) === JSON.stringify([previous.entities, previous.milestones])) return;
    await writeJson(this.file(id), mergeMemory(previous, { entities, milestones }, false).memory);
  }
  async delete(id) {
    try { await fs.unlink(this.file(id)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
