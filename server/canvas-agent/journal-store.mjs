import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fail, object, writeJson } from './memory-store.mjs';
import { normalizeRefCode } from './ref-codes.mjs';

const ENTRY_LIMIT = 20;
const FILE_LIMIT = 64 * 1024;
const refToken = /@?\b[IVBSAT]\d+\b/gi;
const identity = normalizeRefCode;

export function normalizeJournalEntry(value, { resolveRef = identity, secret } = {}) {
  if (!object(value) || typeof value.summary !== 'string') return null;
  const clean = (value, size) => {
    if (typeof value !== 'string') return '';
    const safe = secret ? value.split(secret).join('［已隐藏］') : value;
    return Array.from(safe.replace(/\b(?:sk-[\w-]{8,}|Bearer\s+[\w.-]{8,})/gi, '［已隐藏］')
      .replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim()
      .replace(refToken, code => resolveRef(code) ?? '相关节点')).slice(0, size).join('');
  };
  const summary = clean(value.summary, 140);
  if (!summary) return null;
  const changes = (Array.isArray(value.changes) ? value.changes : []).slice(0, 4).map(change => clean(change, 60)).filter(Boolean);
  const touched_refs = [...new Set((Array.isArray(value.touched_refs) ? value.touched_refs : [])
    .filter(ref => typeof ref === 'string').map(resolveRef).filter(Boolean))].slice(0, 12);
  const next_hint = clean(value.next_hint, 80);
  return { summary, ...(changes.length ? { changes } : {}), ...(touched_refs.length ? { touched_refs } : {}),
    ...(next_hint ? { next_hint } : {}) };
}

export class JournalStore {
  constructor(canvasStore) { this.canvasStore = canvasStore; }

  file(id) { return this.canvasStore.file(id).replace(/\.json$/, '.journal.json'); }

  async recent(id, limit = 8) {
    const file = this.file(id);
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.size > FILE_LIMIT) throw fail(422, 'INVALID_CANVAS_JOURNAL', '交接记录格式无效');
      const doc = JSON.parse(await fs.readFile(file, 'utf8'));
      if (doc?.version !== 1 || doc.canvas_id !== id || !Array.isArray(doc.entries)) {
        throw fail(422, 'INVALID_CANVAS_JOURNAL', '交接记录格式无效');
      }
      const count = Math.max(0, Math.min(ENTRY_LIMIT, Math.floor(limit) || 0));
      if (!count) return [];
      return doc.entries.slice(-count).flatMap(entry => {
        const normalized = normalizeJournalEntry(entry);
        return normalized && typeof entry.id === 'string' && Number.isFinite(Date.parse(entry.ts)) ?
          [{ id: entry.id, ts: entry.ts, ...normalized }] : [];
      });
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }

  async append(id, value, { historicalRefs = [], secret } = {}) {
    return this.canvasStore.serialize(id, async () => {
      const canvas = await this.canvasStore.load(id);
      const refs = new Set([...canvas.nodes.map(node => node.refCode), ...historicalRefs]);
      const normalized = normalizeJournalEntry(value, { secret, resolveRef: input => {
        const ref = normalizeRefCode(input);
        return refs.has(ref) ? ref : null;
      } });
      if (!normalized) throw fail(400, 'INVALID_JOURNAL_ENTRY', '交接摘要不能为空');
      const ts = new Date().toISOString();
      const entry = { id: 'j_' + randomUUID(), ts, ...normalized };
      const entries = await this.recent(id, ENTRY_LIMIT - 1);
      await writeJson(this.file(id), { version: 1, canvas_id: id, updated_at: ts, entries: [...entries, entry] });
    });
  }

  async delete(id) {
    try { await fs.unlink(this.file(id)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
