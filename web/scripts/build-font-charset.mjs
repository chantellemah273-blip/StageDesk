// Collects the character repertoire the Desktop UI needs to render, so the
// self-hosted webfonts can be subset to a small, deterministic file.
//
// Sources:
//  1. every literal character that appears in src/ and index.html  -> all static UI copy
//  2. every character in tests/                                    -> fixture copy / job titles
//  3. tests/fixtures/common-han.txt                                -> common Han for user-generated titles
//
// Emits <downloads/fonts/charset.txt> (override with FONT_SOURCE_DIR), one UTF-8
// file with the collected characters.
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync, mkdirSync } from 'node:fs';
import { join, extname, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = process.env.FONT_SOURCE_DIR
  ? resolve(process.env.FONT_SOURCE_DIR)
  : resolve(ROOT, '..', 'downloads', 'fonts');
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'coverage']);
const TEXT_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.css', '.html', '.json', '.md']);

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (TEXT_EXT.has(extname(name))) out.push(p);
  }
  return out;
}

const files = [...walk(join(ROOT, 'src'))];
if (existsSync(join(ROOT, 'index.html'))) files.push(join(ROOT, 'index.html'));
const testDir = join(ROOT, 'tests');
if (existsSync(testDir)) files.push(...walk(testDir));

const chars = new Set();
for (const f of files) {
  const text = readFileSync(f, 'utf8');
  for (const ch of text) chars.add(ch);
}

// Common Han supplement so job titles / user text degrade gracefully.
const commonPath = join(ROOT, 'tests', 'fixtures', 'common-han.txt');
if (existsSync(commonPath)) {
  for (const ch of readFileSync(commonPath, 'utf8')) chars.add(ch);
}

// Printable ASCII + common CJK punctuation + symbols the UI uses.
for (let c = 0x20; c <= 0x7e; c++) chars.add(String.fromCodePoint(c));
for (const cp of [0x00a0, 0x00b7, 0x2010, 0x2013, 0x2014, 0x2018, 0x2019, 0x201c, 0x201d, 0x2026,
  0x2027, 0x2022, 0x203a, 0x2192, 0x2190, 0x2191, 0x2193, 0x21bb, 0x2212, 0x00d7, 0x00f7,
  0x2264, 0x2265, 0x25b6, 0x25c0, 0x2713, 0x2714, 0x2717, 0x2726, 0x2727, 0xff08, 0xff09,
  0xff0c, 0xff01, 0xff1a, 0xff1b, 0xff1f, 0xff1d, 0x3001, 0x3002, 0x300a, 0x300b,
  0x300c, 0x300d, 0x3010, 0x3011, 0xff5e, 0xffe5, 0x2103, 0x00b0, 0x00a9, 0x00ae]) {
  chars.add(String.fromCodePoint(cp));
}

// CJK Unified Ideographs block coverage: keep every Han char already found, but
// drop control/format/private-use noise that would only bloat the subset.
const out = [...chars].filter((ch) => {
  const cp = ch.codePointAt(0);
  if (cp === 0x0a || cp === 0x0d || cp === 0x09) return false;
  if (cp < 0x20) return false;
  if (cp >= 0xe000 && cp <= 0xf8ff) return false;
  if (cp >= 0x1f000) return false; // emoji: leave to the system font
  return true;
}).sort((a, b) => a.codePointAt(0) - b.codePointAt(0));

mkdirSync(OUT_DIR, { recursive: true });
const target = join(OUT_DIR, 'charset.txt');
writeFileSync(target, out.join(''), 'utf8');

const han = out.filter((c) => c.codePointAt(0) >= 0x3400 && c.codePointAt(0) <= 0x9fff).length;
console.log(JSON.stringify({ files: files.length, total: out.length, han, target }, null, 2));
