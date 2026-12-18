
import fs from 'node:fs/promises';
import path from 'node:path';
import { STATE_DIR } from '../runtime.mjs';
import { fail, object, writeJson } from './memory-store.mjs';
import { loadStyleSkills } from './skill-loader.mjs';

export const EFFORTS = ['none', 'low', 'high', 'max'];
export const MODELS = [
  { id: 'deepseek-flash', label: 'DeepSeek-V4.1-Flash', vision: true, efforts: EFFORTS },
  { id: 'local-qwen', label: '本地 Qwen3.6', vision: false, efforts: ['none'] },
];
export const DEFAULT_CONFIG = {
  provider: 'deepseek',
  base_url: process.env.DIRECTOR_BASE_URL || 'https://api.deepseek.com/v1',
  model: process.env.DIRECTOR_MODEL || 'deepseek-flash',
  reasoning_effort: 'high', auto_execute: true, autopilot_mode: false, vision_auto_caption: true, api_key: '', active_style_skill: null,
};
export function modelSettings(config, input = {}, styleSkills) {
  const model = MODELS.find(model => model.id === (input.model ?? config.model));
  if (!model || (input.reasoning_effort !== undefined && !EFFORTS.includes(input.reasoning_effort))
    || (input.auto_execute !== undefined && typeof input.auto_execute !== 'boolean')
    || (input.autopilot_mode !== undefined && typeof input.autopilot_mode !== 'boolean')) {
    throw fail(400, 'INVALID_DIRECTOR_SETTINGS', '模型或推理等级无效');
  }
  const effort = input.reasoning_effort ?? config.reasoning_effort;
  const explicitStyle = Object.hasOwn(input, 'active_style_skill');
  const value = explicitStyle ? input.active_style_skill : config.active_style_skill;
  const styleId = typeof value === 'string' ? value.trim() || null : null;
  const exists = styleId !== null && (styleSkills ? styleSkills.some(style => style.id === styleId) : !explicitStyle);
  if (explicitStyle && (value !== null && typeof value !== 'string' || styleId !== null && !exists)) {
    throw fail(400, 'INVALID_STYLE_SKILL', '请选择可用的创作风格');
  }
  return { ...config, model: model.id, active_style_skill: exists ? styleId : null, auto_execute: input.auto_execute ?? config.auto_execute,
    autopilot_mode: input.autopilot_mode ?? config.autopilot_mode ?? false,
    reasoning_effort: model.efforts.includes(effort) ? effort : model.efforts.includes('high') ? 'high' : 'none' };
}

function baseUrl(value) {
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) throw new Error();
    if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error();
    return url.href.replace(/\/+$/, '');
  } catch { throw fail(400, 'INVALID_BASE_URL', '连接地址须为 HTTPS 或本机 HTTP'); }
}

export class ConfigStore {
  pending = Promise.resolve();
  constructor(file = path.join(STATE_DIR, 'canvas-agent-config.json'), env = process.env) {
    this.file = file;
    this.env = env;
  }
  async stored(styleSkills) {
    try {
      const stat = await fs.lstat(this.file);
      if (!stat.isFile() || stat.size > 16384) throw new Error('INVALID_DIRECTOR_CONFIG');
      const config = { ...DEFAULT_CONFIG, ...JSON.parse((await fs.readFile(this.file, 'utf8')).replace(/^\uFEFF/, '')) };
      return modelSettings({ ...config, model: MODELS.some(model => model.id === config.model) ? config.model : DEFAULT_CONFIG.model },
        {}, styleSkills ?? await loadStyleSkills());
    } catch (error) { if (error.code === 'ENOENT') return { ...DEFAULT_CONFIG }; throw error; }
  }
  async read(styleSkills) {
    const config = await this.stored(styleSkills);
    const official = new URL(config.base_url).origin === new URL(DEFAULT_CONFIG.base_url).origin;
    return { ...config, api_key: config.api_key || this.env.DIRECTOR_API_KEY || (official ? this.env.DEEPSEEK_API_KEY || '' : ''),
      qwen_base_url: this.env.QWEN_BASE_URL || 'http://127.0.0.1:8316/v1', qwen_model: this.env.QWEN_MODEL || 'qwen3.6' };
  }
  async publicConfig(styleSkills) {
    const styles = styleSkills ?? await loadStyleSkills();
    const { provider, base_url, model, reasoning_effort, auto_execute, autopilot_mode, vision_auto_caption, api_key, active_style_skill } = await this.read(styles);
    return { provider, base_url, model, reasoning_effort, auto_execute, autopilot_mode: !!autopilot_mode, vision_auto_caption, active_style_skill, has_api_key: !!api_key,
      style_skills: styles.map(({ id, name, summary }) => ({ id, name, summary })),
      api_key_masked: api_key ? 'sk-****' + (api_key.length > 8 ? api_key.slice(-4) : '') : '', models: MODELS };
  }
  update(patch) {
    const operation = this.pending.catch(() => {}).then(async () => {
      if (!object(patch) || Object.keys(patch).some(key => !['base_url', 'model', 'reasoning_effort', 'auto_execute', 'autopilot_mode', 'vision_auto_caption', 'api_key', 'active_style_skill'].includes(key))
        || ('api_key' in patch && (typeof patch.api_key !== 'string' || patch.api_key.length > 512 || /[\s\x00-\x1f]/.test(patch.api_key.trim())))
        || ('vision_auto_caption' in patch && typeof patch.vision_auto_caption !== 'boolean')) throw fail(400, 'INVALID_DIRECTOR_SETTINGS', '导演配置无效');
      const styles = await loadStyleSkills();
      const current = await this.stored(styles);
      const next = modelSettings(current, patch, styles);
      if ('base_url' in patch) next.base_url = baseUrl(patch.base_url);
      if (new URL(next.base_url).origin !== new URL(current.base_url).origin) next.api_key = '';
      if ('api_key' in patch) next.api_key = patch.api_key.trim();
      if ('vision_auto_caption' in patch) next.vision_auto_caption = patch.vision_auto_caption;
      await writeJson(this.file, next);
      return this.publicConfig(styles);
    });
    this.pending = operation;
    return operation;
  }
}
