
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = new URL('./skills/', import.meta.url);
let loaded;
export function loadSkills() {
  return loaded ??= fs.readdir(directory).then(files => Promise.all(files.filter(name => /^\d\d-[\w-]+\.md$/.test(name)).sort().map(async id => {
    const content = (await fs.readFile(new URL(id, directory), 'utf8')).trim();
    const [title, ...lines] = content.split(/\r?\n/);
    return { id, title: title.replace(/^#\s*/, ''), summary: lines.find(line => line.trim()) ?? '', content };
  }))).catch(error => { loaded = undefined; throw error; });
}

let autopilotLoaded;
export function loadAutopilotSkill() {
  return autopilotLoaded ??= fs.readFile(new URL('autopilot.md', directory), 'utf8')
    .then(text => text.trim())
    .catch(error => {
      autopilotLoaded = undefined;
      if (error.code === 'ENOENT') return '';
      throw error;
    });
}

export async function loadStyleSkills(root = fileURLToPath(new URL('styles/', directory))) {
  const files = await fs.readdir(root, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const styles = new Map();
  const names = files.filter(entry => entry.isFile() && entry.name.endsWith('.md')).map(entry => entry.name).sort();
  for (const name of names) {
    const text = await fs.readFile(path.join(root, name), 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text);
    if (!match) continue;
    const fields = Object.fromEntries(match[1].split(/\r?\n/).flatMap(line => {
      const header = /^([a-z][a-z0-9_]*):[ \t]*(.*)$/.exec(line);
      return header ? [[header[1], header[2].trim()]] : [];
    }));
    const { id, name: title, summary, default_t2i_model, default_edit_model, default_quality, disable_lora } = fields;
    const content = match[2].trim();
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id ?? '') || !title || !summary || !content || styles.has(id)) continue;
    styles.set(id, { id, name: title, summary, default_t2i_model, default_edit_model, default_quality, disable_lora: disable_lora === 'true', content });
  }
  return [...styles.values()].sort((a, b) => a.id.localeCompare(b.id, 'en'));
}
