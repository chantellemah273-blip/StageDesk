import { deflateSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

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

function pointSegmentDistance(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/**
 * Rasterize a provider-neutral MaskDocument (strokes in source pixel space)
 * into a black/white PNG. White = edit region. This is a pure gateway-side
 * transform; the frontend never touches ComfyUI or filesystem paths.
 */
export function rasterizeMaskPng(document) {
  const width = Math.max(1, Math.min(4096, Number(document?.width) || 0));
  const height = Math.max(1, Math.min(4096, Number(document?.height) || 0));
  const raw = Buffer.alloc(height * (1 + width * 4));
  const strokes = Array.isArray(document?.strokes) ? document.strokes : [];
  for (let y = 0; y < height; y += 1) {
    const row = y * (1 + width * 4);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      let hit = false;
      const px = x + 0.5;
      const py = y + 0.5;
      for (const stroke of strokes) {
        const points = Array.isArray(stroke?.points) ? stroke.points : [];
        const brush = Math.max(1, Number(stroke?.brush_size) || 24);
        for (let i = 0; i < points.length - 1; i += 1) {
          const a = points[i];
          const b = points[i + 1];
          if (!a || !b) continue;
          if (pointSegmentDistance(px, py, Number(a.x), Number(a.y), Number(b.x), Number(b.y)) <= brush / 2) {
            hit = true;
            break;
          }
        }
        if (points.length === 1) {
          const p = points[0];
          if (p && Math.hypot(px - Number(p.x), py - Number(p.y)) <= brush / 2) hit = true;
        }
        if (hit) break;
      }
      const off = row + 1 + x * 4;
      raw[off] = raw[off + 1] = raw[off + 2] = hit ? 255 : 0;
      raw[off + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}
