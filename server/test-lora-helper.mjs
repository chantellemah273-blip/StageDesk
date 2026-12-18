import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HELPER = path.join(ROOT, 'server', 'tools', 'lora-helper.mjs');
const SOURCE_REGISTRY = path.join(ROOT, 'server', 'krea-registry.mjs');

function writeSafetensors(file, payload = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])) {
  const header = Buffer.from(JSON.stringify({
    __metadata__: { format: 'pt' },
    'lora_unet_demo.weight': { dtype: 'F16', shape: [2, 2], data_offsets: [0, payload.length] },
  }), 'utf8');
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(header.length), 0);
  fs.writeFileSync(file, Buffer.concat([length, header, payload]));
}

function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase();
}

function cli(args, env = {}) {
  return spawnSync(process.execPath, [HELPER, ...args], {
    encoding: 'utf8',
    timeout: 30000,
    env: {
      ...process.env,
      COMFYUI_ROOT: '',
      STAGEDESK_LORA_CONFIG: '',
      COMFYUI_URL: 'http://127.0.0.1:1',
      STAGEDESK_URL: 'http://127.0.0.1:1',
      ...env,
    },
  });
}

test('lora-helper inspect/install/list/verify/remove lifecycle never edits source code', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stagedesk-lora-helper-'));
  const config = path.join(dir, 'loras.json');
  const comfyRoot = path.join(dir, 'comfy');
  const sourceDir = path.join(dir, 'downloads');
  fs.mkdirSync(sourceDir, { recursive: true });
  const validFile = path.join(sourceDir, 'Ink_Style_V1.safetensors');
  const secondFile = path.join(sourceDir, 'cinematic.safetensors');
  const corruptFile = path.join(sourceDir, 'broken.safetensors');
  writeSafetensors(validFile);
  writeSafetensors(secondFile, Buffer.from([9, 9, 9]));
  fs.writeFileSync(corruptFile, '<!doctype html><html>404 Not Found</html>');

  const registryBefore = fs.readFileSync(SOURCE_REGISTRY, 'utf8');
  const registryMtime = fs.statSync(SOURCE_REGISTRY).mtimeMs;
  const commonEnv = { COMFYUI_URL: 'http://127.0.0.1:1', STAGEDESK_URL: 'http://127.0.0.1:1' };

  try {
    // Empty registry list is friendly and succeeds.
    const empty = cli(['list', '--config', config], commonEnv);
    assert.equal(empty.status, 0, empty.stderr);
    assert.match(empty.stdout, /No custom LoRAs configured/);

    // inspect: valid file reports real header + hash.
    const inspected = cli(['inspect', validFile, '--base', 'qwen21'], commonEnv);
    assert.equal(inspected.status, 0, inspected.stderr);
    assert.match(inspected.stdout, /safetensors OK/);
    assert.match(inspected.stdout, new RegExp(sha256File(validFile)));
    assert.match(inspected.stdout, /"compatible_models": \[\s*"qwen21_stock_t2i",\s*"qwen21_stock_edit"\s*\]/);

    // inspect: HTML error page saved as .safetensors is rejected.
    const corrupt = cli(['inspect', corruptFile, '--base', 'qwen21'], commonEnv);
    assert.notEqual(corrupt.status, 0);
    assert.match(corrupt.stderr, /safetensors|文件/);

    // install with COMFYUI_ROOT copies the weight and writes the local config.
    const installed = cli([
      'install', validFile,
      '--config', config,
      '--comfy-root', comfyRoot,
      '--base', 'qwen21',
      '--id', 'ink_style_demo',
      '--name', 'Ink Style Demo',
      '--category', '风格',
      '--trigger', 'ink wash',
      '--default', '0.7',
      '--min', '0.3',
      '--max', '1.1',
      '--step', '0.1',
    ], commonEnv);
    assert.equal(installed.status, 0, installed.stderr);
    const copied = path.join(comfyRoot, 'models', 'loras', 'Ink_Style_V1.safetensors');
    assert.ok(fs.existsSync(copied), 'weight should be copied into COMFYUI_ROOT/models/loras');
    assert.equal(sha256File(copied), sha256File(validFile));

    const saved = JSON.parse(fs.readFileSync(config, 'utf8'));
    assert.equal(saved.loras.length, 1);
    const entry = saved.loras[0];
    assert.equal(entry.id, 'ink_style_demo');
    assert.equal(entry.display_name, 'Ink Style Demo');
    assert.equal(entry.category, '风格');
    assert.equal(entry.comfy_name, 'Ink_Style_V1.safetensors');
    assert.equal(entry.trigger, 'ink wash');
    assert.equal(entry.bytes, fs.statSync(validFile).size);
    assert.equal(entry.sha256, sha256File(validFile));
    assert.equal(entry.default_strength, 0.7);
    assert.equal(entry.min_strength, 0.3);
    assert.equal(entry.max_strength, 1.1);
    assert.equal(entry.strength_step, 0.1);
    assert.deepEqual(entry.compatible_models, ['qwen21_stock_t2i', 'qwen21_stock_edit']);

    // duplicate id is rejected.
    const duplicate = cli(['install', validFile, '--config', config, '--comfy-root', comfyRoot, '--base', 'qwen21', '--id', 'ink_style_demo'], commonEnv);
    assert.notEqual(duplicate.status, 0);
    assert.match(duplicate.stderr, /已存在/);

    // list shows the installed entry as available.
    const listed = cli(['list', '--config', config, '--comfy-root', comfyRoot], commonEnv);
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /ink_style_demo \| Ink Style Demo/);
    assert.match(listed.stdout, /available/);

    // verify passes on the installed weight.
    const verified = cli(['verify', '--config', config, '--comfy-root', comfyRoot], commonEnv);
    assert.equal(verified.status, 0, verified.stdout + verified.stderr);
    assert.match(verified.stdout, /\[OK\] ink_style_demo/);
    assert.match(verified.stdout, /\[SKIP\] ComfyUI unavailable/);

    // install without COMFYUI_ROOT registers an existing relative path without copying.
    const relInstall = cli([
      'install', secondFile,
      '--config', config,
      '--base', 'krea2',
      '--comfy-name', 'krea2/cinematic.safetensors',
      '--id', 'cinematic_demo',
      '--name', 'Cinematic Demo',
    ], commonEnv);
    assert.equal(relInstall.status, 0, relInstall.stderr);
    assert.match(relInstall.stdout, /COMFYUI_ROOT is not set/);
    const saved2 = JSON.parse(fs.readFileSync(config, 'utf8'));
    assert.equal(saved2.loras.length, 2);
    assert.equal(saved2.loras[1].comfy_name, 'krea2/cinematic.safetensors');
    assert.deepEqual(saved2.loras[1].compatible_models, ['krea2_turbo']);
    const kreaTarget = path.join(comfyRoot, 'models', 'loras', 'krea2', 'cinematic.safetensors');
    assert.equal(fs.existsSync(kreaTarget), false, 'registration-only install must not copy files');

    // custom base requires explicit --models.
    const missingModels = cli(['install', secondFile, '--config', config, '--base', 'custom', '--id', 'custom_fail'], commonEnv);
    assert.notEqual(missingModels.status, 0);
    assert.match(missingModels.stderr, /--models/);

    // dry-run does not modify config.
    const beforeDry = fs.readFileSync(config, 'utf8');
    const dry = cli(['install', validFile, '--config', config, '--comfy-root', comfyRoot, '--base', 'qwen21', '--comfy-name', 'dry_run.safetensors', '--id', 'dry_run_demo', '--dry-run'], commonEnv);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /DRY RUN/);
    assert.equal(fs.readFileSync(config, 'utf8'), beforeDry);

    // remove unregisters but keeps weights.
    const removed = cli(['remove', 'cinematic_demo', '--config', config], commonEnv);
    assert.equal(removed.status, 0, removed.stderr);
    const afterRemove = JSON.parse(fs.readFileSync(config, 'utf8'));
    assert.deepEqual(afterRemove.loras.map(item => item.id), ['ink_style_demo']);
    const missingRemove = cli(['remove', 'cinematic_demo', '--config', config], commonEnv);
    assert.notEqual(missingRemove.status, 0);

    // Source registry was never touched by any command.
    assert.equal(fs.readFileSync(SOURCE_REGISTRY, 'utf8'), registryBefore);
    assert.equal(fs.statSync(SOURCE_REGISTRY).mtimeMs, registryMtime);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
