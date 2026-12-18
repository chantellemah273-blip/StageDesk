// Generates simple placeholder PWA icons without any external dependency.
// Pure Node: PNG signature + IHDR + zlib-compressed IDAT + IEND.
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(root, 'public', 'icons');
mkdirSync(outDir, { recursive: true });

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])), 8 + data.length);
  return out;
}

function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function renderIcon(size) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  const dark = [11, 14, 20];
  const mid = [30, 58, 138];
  const violet = [124, 58, 237];
  const segments = [
    [0.28, 0.74, 0.28, 0.3],
    [0.28, 0.3, 0.5, 0.5],
    [0.5, 0.5, 0.72, 0.3],
    [0.72, 0.3, 0.72, 0.74],
  ];
  const thickness = size * 0.055;
  for (let y = 0; y < size; y += 1) {
    const row = y * (1 + size * 4);
    raw[row] = 0;
    for (let x = 0; x < size; x += 1) {
      const t = (x + y) / (2 * (size - 1));
      const r = Math.round(dark[0] + (mid[0] - dark[0]) * t * 1.6);
      const g = Math.round(dark[1] + (violet[1] - dark[1]) * t * 1.2);
      const b = Math.round(dark[2] + (violet[2] - dark[2]) * t * 1.5);
      let alpha = 255;
      let white = 0;
      for (const [ax, ay, bx, by] of segments) {
        if (segDist(x + 0.5, y + 0.5, ax * size, ay * size, bx * size, by * size) <= thickness / 2) {
          white = 1;
          break;
        }
      }
      const rr = white ? 244 : Math.min(255, Math.max(0, r));
      const gg = white ? 246 : Math.min(255, Math.max(0, g));
      const bb = white ? 250 : Math.min(255, Math.max(0, b));
      const off = row + 1 + x * 4;
      raw[off] = rr;
      raw[off + 1] = gg;
      raw[off + 2] = bb;
      raw[off + 3] = alpha;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

for (const size of [192, 512]) {
  const file = resolve(outDir, `icon-${size}.png`);
  writeFileSync(file, renderIcon(size));
  console.log(`generated ${file}`);
}
