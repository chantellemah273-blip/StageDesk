#!/usr/bin/env node
/**
 * StageDesk · custom LoRA helper.
 *
 * Reads and writes the user's local LoRA registry JSON
 * (`config/loras.local.json` by default, or `--config <path>` /
 * `STAGEDESK_LORA_CONFIG`). It never edits source code.
 */
import '../env-loader.mjs';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CONFIG_DIR, PROJECT_ROOT, COMFYUI_URL } from '../runtime.mjs';
import { parseLoraConfig, resolveLoraFilePath, validateLoraEntry } from '../krea-registry.mjs';

const DEFAULT_CONFIG_FILE = path.join(CONFIG_DIR, 'loras.local.json');

const BASE_PROFILES = {
  krea2: {
    base_model: 'Krea 2',
    subdir: 'krea2',
    compatible_models: ['krea2_turbo'],
    default_strength: 0.8,
    min_strength: 0.4,
    max_strength: 1.2,
  },
  qwen21: {
    base_model: 'Qwen Image 2.1',
    subdir: '',
    compatible_models: ['qwen21_stock_t2i', 'qwen21_stock_edit'],
    default_strength: 0.8,
    min_strength: 0.4,
    max_strength: 1.2,
  },
  flux: {
    base_model: 'FLUX.2 Klein 4B',
    subdir: '',
    compatible_models: ['flux_klein_4b'],
    default_strength: 0.8,
    min_strength: 0.4,
    max_strength: 1.2,
  },
  wan22: {
    base_model: 'Wan 2.2',
    subdir: '',
    compatible_models: ['wan22_cinema_i2v', 'wan22_i2v_lightning', 'wan22_fun_control', 'wan22_fun_camera', 'wan22_s2v'],
    default_strength: 0.8,
    min_strength: 0.4,
    max_strength: 1.2,
  },
  custom: {
    base_model: 'Custom',
    subdir: '',
    compatible_models: [],
    default_strength: 0.8,
    min_strength: 0.4,
    max_strength: 1.2,
  },
};

function usage() {
  console.log(`
StageDesk · custom LoRA helper (server/tools/lora-helper.mjs)

Usage:
  node server/tools/lora-helper.mjs list [--config <file>]
      List user-installed LoRAs from config/loras.local.json.

  node server/tools/lora-helper.mjs verify [--config <file>]
      Verify installed files (existence, byte size, SHA256) and optionally
      probe ComfyUI/Gateway when they are reachable.

  node server/tools/lora-helper.mjs inspect <file.safetensors> [options]
      Validate the safetensors header, compute bytes + SHA256 and print the
      registry entry that would be written (no files are changed).

  node server/tools/lora-helper.mjs install <file.safetensors> [options]
      Validate a safetensors weight, optionally copy it to
      <COMFYUI_ROOT>/models/loras and register it in config/loras.local.json.

  node server/tools/lora-helper.mjs remove <id> [--config <file>]
      Unregister a custom LoRA from the local config (weights are kept).

Options:
  --config <file>         Local LoRA registry JSON (default: config/loras.local.json,
                          or STAGEDESK_LORA_CONFIG env var)
  --base <name>           krea2 | qwen21 | flux | wan22 | custom
  --models <id1,id2>      Explicit compatible model ids (overrides --base list)
  --id <id>               Unique lowercase id (default: derived from filename)
  --name "<name>"         Display name shown in the UI
  --category "<label>"    Display category (default: 自定义)
  --trigger "<text>"      Optional trigger words saved with the entry
  --comfy-name <relpath>  Relative path under ComfyUI/models/loras
  --comfy-root <dir>      ComfyUI install root (default: COMFYUI_ROOT env var)
  --creator "<name>"      Optional creator name
  --source "<url>"        Optional source URL
  --version "<ver>"       Optional version label
  --default <n>           Default strength (default 0.8)
  --min <n>               Minimum strength (default 0.4)
  --max <n>               Maximum strength (default 1.2)
  --step <n>              Slider step (default 0.05)
  --dry-run               Preview only; do not copy files or write config

Environment:
  COMFYUI_ROOT            ComfyUI install root containing models/loras
  COMFYUI_URL             ComfyUI API endpoint (default http://127.0.0.1:8188)
  STAGEDESK_LORA_CONFIG   Alternative local LoRA registry path
`.trim());
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

function resolveConfigPath(flags) {
  const configured = flags.config || process.env.STAGEDESK_LORA_CONFIG;
  return configured ? path.resolve(String(configured)) : DEFAULT_CONFIG_FILE;
}

function resolveLoraDir(flags) {
  const root = flags['comfy-root'] || process.env.COMFYUI_ROOT;
  return root
    ? path.join(path.resolve(String(root)), 'models', 'loras')
    : path.join(PROJECT_ROOT, 'ComfyUI', 'models', 'loras');
}

/**
 * Validates that a file has a genuine safetensors binary header:
 * 8-byte little-endian header length + valid UTF-8 JSON object with tensor entries.
 * Catches corrupted downloads (e.g. HTML 404/login pages saved as .safetensors).
 */
async function validateSafetensors(filePath) {
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) throw new Error(`不是普通文件: ${filePath}`);
  if (stat.size < 64) throw new Error(`文件过小 (${stat.size} bytes)，不可能是有效的 LoRA 权重`);

  const handle = await fs.open(filePath, 'r');
  try {
    const lenBuf = Buffer.alloc(8);
    await handle.read(lenBuf, 0, 8, 0);
    const headerLen = Number(lenBuf.readBigUInt64LE(0));
    if (!Number.isFinite(headerLen) || headerLen <= 2 || headerLen > 64 * 1024 * 1024 || headerLen >= stat.size) {
      throw new Error(`非法 safetensors 文件头长度 (${headerLen}) —— 可能下载到了 HTML 错误页或损坏文件`);
    }
    const headerBuf = Buffer.alloc(headerLen);
    await handle.read(headerBuf, 0, headerLen, 8);
    let header;
    try {
      header = JSON.parse(headerBuf.toString('utf8'));
    } catch {
      throw new Error('safetensors 文件头不是合法 JSON，文件已损坏');
    }
    if (!header || typeof header !== 'object') {
      throw new Error('safetensors 元数据为空');
    }
    const tensorKeys = Object.keys(header).filter((k) => k !== '__metadata__');
    if (tensorKeys.length === 0) {
      throw new Error('safetensors 中未包含任何权重张量');
    }
    return {
      bytes: stat.size,
      tensorCount: tensorKeys.length,
      sampleKeys: tensorKeys.slice(0, 4),
      metadata: header.__metadata__ || {},
    };
  } finally {
    await handle.close();
  }
}

async function computeSha256(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex').toUpperCase();
}

async function readRawConfig(configPath, { allowMissing = true } = {}) {
  let raw;
  try {
    raw = await fs.readFile(configPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' && allowMissing) return { root: { version: 1 }, list: [], exists: false };
    throw error;
  }
  let data;
  try {
    data = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`LoRA 配置文件不是合法 JSON: ${configPath} (${error.message})`);
  }
  if (Array.isArray(data)) return { root: { version: 1 }, list: data, exists: true };
  if (!data || typeof data !== 'object' || !Array.isArray(data.loras)) {
    throw new Error(`LoRA 配置文件格式错误: ${configPath}（需为数组或包含 loras 数组的对象）`);
  }
  return { root: { ...data }, list: data.loras, exists: true };
}

async function writeRawConfig(configPath, root, list) {
  const payload = { ...root, version: root.version ?? 1, loras: list };
  delete payload._config_file;
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  const temporary = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  try {
    await fs.rename(temporary, configPath);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

function parseModelList(value) {
  if (value === undefined || value === null || value === true) return null;
  const list = String(value).split(',').map(item => item.trim()).filter(Boolean);
  if (!list.length) throw new Error('--models 不能为空');
  for (const id of list) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) throw new Error(`--models 中的模型 id 非法: ${id}`);
  }
  return [...new Set(list)];
}

function buildEntrySpec({ filePath, bytes, sha256, flags, requireModels = true }) {
  const filename = path.basename(filePath);
  if (!filename.toLowerCase().endsWith('.safetensors')) {
    throw new Error(`文件名必须以 .safetensors 结尾，当前为: ${filename}`);
  }
  const baseKey = flags.base ? String(flags.base).toLowerCase() : (flags.models ? 'custom' : '');
  const profile = baseKey ? BASE_PROFILES[baseKey] : null;
  if (baseKey && !profile) {
    throw new Error(`--base 必须是: ${Object.keys(BASE_PROFILES).join(' | ')}`);
  }
  if (!baseKey && requireModels) {
    throw new Error('请通过 --base <krea2|qwen21|flux|wan22|custom> 或 --models <id1,id2> 指定兼容模型');
  }
  const explicitModels = parseModelList(flags.models);
  const compatibleModels = explicitModels ?? (profile ? [...profile.compatible_models] : []);
  if (requireModels && compatibleModels.length === 0) {
    throw new Error('请通过 --models <id1,id2> 指定兼容模型（custom 基座必须显式提供）');
  }

  const rawId = flags.id
    ? String(flags.id)
    : filename.replace(/\.safetensors$/i, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  if (!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(rawId)) {
    throw new Error(`--id 格式非法（需 2~64 位小写字母/数字/下划线/短横线）: ${rawId}`);
  }

  const minStrength = Number(flags.min ?? profile?.min_strength ?? 0.4);
  const maxStrength = Number(flags.max ?? profile?.max_strength ?? 1.2);
  const defaultStrength = Number(flags.default ?? profile?.default_strength ?? 0.8);
  const strengthStep = Number(flags.step ?? 0.05);
  if (![minStrength, maxStrength, defaultStrength, strengthStep].every(Number.isFinite)) {
    throw new Error('强度参数必须为合法数字');
  }
  if (minStrength > defaultStrength || defaultStrength > maxStrength) {
    throw new Error(`强度范围非法：需满足 min (${minStrength}) <= default (${defaultStrength}) <= max (${maxStrength})`);
  }
  if (strengthStep <= 0) throw new Error('--step 必须大于 0');

  const explicitComfyName = flags['comfy-name'] && flags['comfy-name'] !== true ? String(flags['comfy-name']) : null;
  const subdir = profile?.subdir || '';
  const comfyName = explicitComfyName
    ? explicitComfyName.replace(/\\/g, '/').replace(/^\/+/, '')
    : (subdir ? `${subdir}/${filename}` : filename);
  if (!comfyName.toLowerCase().endsWith('.safetensors') || comfyName.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error(`--comfy-name 非法: ${comfyName}`);
  }

  const compatibilityStatus = {};
  for (const model of compatibleModels) compatibilityStatus[model] = 'LOAD PASS / EFFECT NOT VERIFIED';

  return {
    id: rawId,
    display_name: String(flags.name && flags.name !== true ? flags.name : rawId),
    category: String(flags.category && flags.category !== true ? flags.category : '自定义'),
    filename,
    comfy_name: comfyName,
    base_model: profile?.base_model && profile.base_model !== 'Custom'
      ? profile.base_model
      : String(flags['base-model'] && flags['base-model'] !== true ? flags['base-model'] : 'Custom'),
    compatible_models: compatibleModels,
    compatibility_status: compatibilityStatus,
    creator: String(flags.creator && flags.creator !== true ? flags.creator : 'local'),
    source: String(flags.source && flags.source !== true ? flags.source : 'local'),
    download_source: String(flags.source && flags.source !== true ? flags.source : 'local'),
    source_type: 'LOCAL / INSTALLED',
    version: String(flags.version && flags.version !== true ? flags.version : '1.0'),
    version_id: 1,
    released_at: new Date().toISOString(),
    bytes,
    sha256,
    license: {
      name: 'UNKNOWN',
      allow_no_credit: true,
      allow_commercial_use: ['UNKNOWN'],
      allow_derivatives: true,
      allow_different_license: true,
    },
    default_strength: defaultStrength,
    min_strength: minStrength,
    max_strength: maxStrength,
    strength_step: strengthStep,
    strength_source: 'Configured via lora-helper.mjs; verify visual output after first generation.',
    trigger: flags.trigger && flags.trigger !== true ? String(flags.trigger) : null,
  };
}

async function fileStatus(entry, loraDir) {
  let filePath;
  try {
    filePath = resolveLoraFilePath(entry, loraDir);
  } catch (error) {
    return { filePath: null, exists: false, sizeOk: false, hashOk: false, error: error.message };
  }
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    return { filePath, exists: false, sizeOk: false, hashOk: false };
  }
  const sizeOk = entry.bytes === null || entry.bytes === undefined || stat.size === entry.bytes;
  let hashOk = true;
  if (entry.sha256) {
    const actual = await computeSha256(filePath);
    hashOk = actual === entry.sha256;
  }
  return { filePath, exists: stat.isFile(), sizeOk, hashOk, bytes: stat.size };
}

async function cmdList(flags) {
  const configPath = resolveConfigPath(flags);
  const { root, list, exists } = await readRawConfig(configPath);
  const entries = parseLoraConfig(list, configPath);
  const loraDir = resolveLoraDir(flags);
  console.log(`Config: ${configPath}${exists ? '' : ' (not created yet)'}`);
  console.log(`LoRA directory: ${loraDir}`);
  if (!entries.length) {
    console.log('No custom LoRAs configured. Install one with:');
    console.log('  npm run lora:install -- <file.safetensors> --base qwen21 --id <id> --name "<name>"');
    return;
  }
  console.log(`Configured LoRAs: ${entries.length}`);
  for (const entry of entries) {
    const status = await fileStatus(entry, loraDir);
    const available = status.exists && status.sizeOk && status.hashOk;
    console.log(
      `- ${entry.id} | ${entry.display_name} | base=${entry.base_model} | models=${entry.compatible_models.join(', ')}` +
      ` | strength=${entry.min_strength}..${entry.max_strength} (default ${entry.default_strength}, step ${entry.strength_step})` +
      ` | file=${status.filePath || '(invalid)'} | ${available ? 'available' : 'unavailable'}`
    );
    if (root._comment) console.log(`  note: ${String(root._comment).split('\n')[0]}`);
  }
}

async function cmdVerify(flags) {
  const configPath = resolveConfigPath(flags);
  const { list } = await readRawConfig(configPath);
  const entries = parseLoraConfig(list, configPath);
  const loraDir = resolveLoraDir(flags);
  console.log(`Config: ${configPath}`);
  console.log(`LoRA directory: ${loraDir}`);
  let allOk = true;

  if (!entries.length) {
    console.log('No custom LoRAs configured.');
  } else {
    console.log('=== 1. Local file + byte size + SHA256 ===');
    for (const entry of entries) {
      const status = await fileStatus(entry, loraDir);
      const ok = status.exists && status.sizeOk && status.hashOk;
      if (!ok) allOk = false;
      const detail = !status.exists
        ? `MISSING (${status.filePath || 'invalid path'})`
        : !status.sizeOk
          ? `SIZE MISMATCH (expected ${entry.bytes}, got ${status.bytes})`
          : !status.hashOk
            ? 'SHA256 MISMATCH'
            : 'OK';
      console.log(`[${ok ? 'OK' : 'FAIL'}] ${entry.id} -> ${status.filePath} | ${detail}`);
    }

    const comfyUrl = (process.env.COMFYUI_URL || COMFYUI_URL).replace(/\/+$/, '');
    console.log(`\n=== 2. ComfyUI recognition (${comfyUrl}) ===`);
    try {
      const res = await fetch(`${comfyUrl}/object_info/LoraLoaderModelOnly`, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const info = await res.json();
      const names = info?.LoraLoaderModelOnly?.input?.required?.lora_name?.[0] || [];
      const recognized = new Set(names.map(String));
      for (const entry of entries) {
        const variants = new Set([entry.comfy_name, entry.comfy_name.replace(/\//g, '\\')]);
        const ok = [...variants].some(name => recognized.has(name));
        if (!ok) allOk = false;
        console.log(`[${ok ? 'OK' : 'NOT FOUND IN COMFYUI'}] ${entry.id} -> comfy_name="${entry.comfy_name}"`);
      }
    } catch (error) {
      console.log(`[SKIP] ComfyUI unavailable: ${error.message}`);
    }

    const gatewayUrl = String(process.env.STAGEDESK_URL || 'http://127.0.0.1:3308').replace(/\/+$/, '');
    console.log(`\n=== 3. Gateway API (${gatewayUrl}/api/krea/loras) ===`);
    try {
      const res = await fetch(`${gatewayUrl}/api/krea/loras`, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const apiIds = (data.loras || []).map(item => `${item.id}:${item.available ? 'ok' : 'unavailable'}`);
      console.log(`Gateway returned ${apiIds.length} entries: ${apiIds.join(', ') || '(none)'}`);
    } catch (error) {
      console.log(`[SKIP] Gateway unavailable: ${error.message}`);
    }
  }

  if (!allOk) {
    console.error('\nSome LoRAs did not pass verification. Check file paths, byte sizes and SHA256 values.');
    process.exitCode = 1;
  } else {
    console.log('\nAll configured LoRAs verified.');
  }
}

async function cmdInspect(sourcePath, flags) {
  if (!sourcePath) throw new Error('请提供 .safetensors 文件路径');
  const absSource = path.resolve(sourcePath);
  const info = await validateSafetensors(absSource);
  const sha256 = await computeSha256(absSource);
  const hasModelTarget = Boolean(flags.base || flags.models);
  const spec = buildEntrySpec({ filePath: absSource, bytes: info.bytes, sha256, flags, requireModels: hasModelTarget });
  const validated = validateLoraEntry({ ...spec, compatible_models: spec.compatible_models.length ? spec.compatible_models : ['__inspect_only__'] });
  const outputEntry = { ...validated, compatible_models: spec.compatible_models, compatibility_status: spec.compatibility_status };
  delete outputEntry._config_file;
  if (!outputEntry.trigger) delete outputEntry.trigger;
  if (hasModelTarget) {
    console.log(`safetensors OK: ${info.bytes} bytes, ${info.tensorCount} tensors, sha256=${sha256}`);
    console.log(JSON.stringify(outputEntry, null, 2));
  } else {
    console.log(`safetensors OK: ${info.bytes} bytes, ${info.tensorCount} tensors, sha256=${sha256}`);
    console.log('Pass --base <krea2|qwen21|flux|wan22|custom> or --models <id1,id2> to preview a full registry entry.');
  }
}

async function cmdInstall(sourcePath, flags) {
  if (!sourcePath) throw new Error('请提供源 .safetensors 文件路径');
  const absSource = path.resolve(sourcePath);
  const configPath = resolveConfigPath(flags);
  const { root, list } = await readRawConfig(configPath);
  const existing = parseLoraConfig(list, configPath);

  const info = await validateSafetensors(absSource);
  const sha256 = await computeSha256(absSource);
  const spec = buildEntrySpec({ filePath: absSource, bytes: info.bytes, sha256, flags, requireModels: true });
  // Full structural validation before touching disk.
  validateLoraEntry(spec);

  if (existing.some((entry) => entry.id === spec.id)) {
    throw new Error(`配置中已存在相同 id: ${spec.id}（请先 remove 或更换 --id）`);
  }
  const normalizedComfy = spec.comfy_name.replace(/\\/g, '/');
  if (existing.some((entry) => entry.comfy_name.replace(/\\/g, '/') === normalizedComfy)) {
    throw new Error(`配置中已存在相同 comfy_name: ${spec.comfy_name}`);
  }

  const loraDir = resolveLoraDir(flags);
  const targetPath = resolveLoraFilePath(spec, loraDir);
  const samePath = path.resolve(absSource).toLowerCase() === path.resolve(targetPath).toLowerCase();
  const comfyRootConfigured = Boolean(flags['comfy-root'] || process.env.COMFYUI_ROOT);

  if (comfyRootConfigured && !samePath) {
    try {
      await fs.access(targetPath);
      throw new Error(`目标位置已存在同名文件: ${targetPath}（拒绝覆盖）`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  if (flags['dry-run']) {
    console.log('[DRY RUN] config:', configPath);
    if (comfyRootConfigured) console.log('[DRY RUN] copy:', absSource, '->', targetPath);
    else console.log('[DRY RUN] COMFYUI_ROOT is not set; no file copy. Registering relative path:', spec.comfy_name);
    console.log(JSON.stringify(spec, null, 2));
    return;
  }

  if (comfyRootConfigured) {
    if (!samePath) {
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.copyFile(absSource, targetPath);
      console.log(`Copied weights to: ${targetPath}`);
    } else {
      console.log(`File already in place: ${targetPath}`);
    }
  } else {
    console.log(`COMFYUI_ROOT is not set; registered relative path "${spec.comfy_name}" without copying.`);
    console.log(`Place the file under <your ComfyUI>/models/loras/${spec.comfy_name} (or set COMFYUI_ROOT and reinstall).`);
  }

  const savedEntry = { ...validateLoraEntry(spec) };
  delete savedEntry._config_file;
  if (!savedEntry.trigger) delete savedEntry.trigger;
  await writeRawConfig(configPath, root, [...list, savedEntry]);
  // Self-check: the written file must parse back cleanly.
  const check = await readRawConfig(configPath, { allowMissing: false });
  parseLoraConfig(check.list, configPath);

  console.log(`Registered LoRA "${spec.id}" in ${configPath}`);
  console.log('Next: restart the gateway (or reload it) and run `npm run lora:verify`.');
}

async function cmdRemove(id, flags) {
  if (!id) throw new Error('请提供要移除的 LoRA id');
  const configPath = resolveConfigPath(flags);
  const { root, list } = await readRawConfig(configPath, { allowMissing: false });
  const index = list.findIndex((raw) => raw && raw.id === id);
  if (index < 0) throw new Error(`配置中未找到 LoRA id: ${id}`);
  const next = list.filter((_, i) => i !== index);
  if (flags['dry-run']) {
    console.log(`[DRY RUN] would remove "${id}" from ${configPath}`);
    return;
  }
  await writeRawConfig(configPath, root, next);
  console.log(`Removed "${id}" from ${configPath} (weight files were not deleted).`);
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const [cmd, target] = positional;
  if (!cmd || cmd === 'help' || flags.help) {
    usage();
    return;
  }
  if (cmd === 'list') return cmdList(flags);
  if (cmd === 'verify') return cmdVerify(flags);
  if (cmd === 'inspect') return cmdInspect(target, flags);
  if (cmd === 'install') return cmdInstall(target, flags);
  if (cmd === 'remove') return cmdRemove(target, flags);
  throw new Error(`未知命令: ${cmd}（支持: list | verify | inspect | install | remove）`);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
