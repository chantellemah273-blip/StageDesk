import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

function probe(t, contents, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'stagedesk-env-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'server');
  mkdirSync(cwd);
  const loader = join(cwd, 'env-loader.mjs');
  copyFileSync(new URL('./env-loader.mjs', import.meta.url), loader);
  writeFileSync(join(cwd, '.env'), 'SD_TEST_A=wrong-directory');
  if (contents != null) writeFileSync(join(root, '.env'), contents);
  const env = { ...process.env, STAGEDESK_SKIP_DOTENV: '0' };
  delete env.SD_TEST_A;
  delete env.SD_TEST_B;
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(loader).href, '-e',
    'process.stdout.write(JSON.stringify([process.env.SD_TEST_A, process.env.SD_TEST_B]))'], {
    cwd, encoding: 'utf8', env: { ...env, ...overrides }
  });
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

test('loads the repository file independently of cwd and keeps equals signs', t => {
  assert.deepEqual(probe(t, '\n# comment\nSD_TEST_A=a=b=c # trailing\nSD_TEST_B='), ['a=b=c', '']);
});

test('quoted values preserve spaces and hashes without logging them', t => {
  assert.deepEqual(probe(t, `SD_TEST_A=' abc # ' \r\nSD_TEST_B="d=e#f" # note`), [' abc # ', 'd=e#f']);
});

test('explicit shell values win, including an empty string', t => {
  assert.deepEqual(probe(t, 'SD_TEST_A=file\nSD_TEST_B=file', {
    SD_TEST_A: 'shell', SD_TEST_B: ''
  }), ['shell', '']);
});

test('the shell can disable file loading', t => {
  assert.deepEqual(probe(t, 'SD_TEST_A=file', { STAGEDESK_SKIP_DOTENV: '1' }), [null, null]);
});

test('a missing root file is silent and does not fall back to cwd', t => {
  assert.deepEqual(probe(t, null), [null, null]);
});
