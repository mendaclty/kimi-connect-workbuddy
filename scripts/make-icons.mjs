import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { PROJECT_ROOT } from '../src/config.js';

const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}

function makePng(size) {
  const buf = Buffer.alloc((size * 4 + 1) * size);
  const c = size / 2;
  const radius = size * 0.22;

  function inRoundedRect(x, y, x0, y0, w, h, r) {
    const px = Math.min(Math.max(x, x0 + r), x0 + w - r);
    const py = Math.min(Math.max(y, y0 + r), y0 + h - r);
    return (x - px) ** 2 + (y - py) ** 2 <= r * r;
  }

  for (let y = 0; y < size; y += 1) {
    const rowOff = y * (size * 4 + 1);
    buf[rowOff] = 0; // filter type
    for (let x = 0; x < size; x += 1) {
      const o = rowOff + 1 + x * 4;
      let r = 0, g = 0, b = 0, a = 0;

      if (inRoundedRect(x + 0.5, y + 0.5, 0, 0, size, size, radius)) {
        // Vertical blue gradient: #2563eb -> #3b82f6
        const t = y / size;
        r = Math.round(37 + (59 - 37) * t);
        g = Math.round(99 + (130 - 99) * t);
        b = Math.round(235 + (246 - 235) * t);
        a = 255;
      }

      // White "K" monogram on left-center + bridge arc on right (clean vector geometry).
      const nx = x / size, ny = y / size;
      // Vertical stem of K
      const stem = nx >= 0.25 && nx <= 0.32 && ny >= 0.27 && ny <= 0.73;
      // Upper arm and lower leg of K
      const dx = nx - 0.32, dy = ny - 0.5;
      const upper = dx >= 0 && dx <= 0.2 && Math.abs(dy + dx * 0.95) < 0.04;
      const lower = dx >= 0 && dx <= 0.21 && Math.abs(dy - dx * 1.05) < 0.045;
      if (stem || upper || lower) { r = 255; g = 255; b = 255; a = 255; }

      // Bridge link ring on right side (white ring with blue center + link node)
      const rx = (nx - 0.66) * 1.0, ry = (ny - 0.5) * 1.0;
      const d = Math.sqrt(rx * rx + ry * ry);
      if (d <= 0.21 && d >= 0.13) { r = 255; g = 255; b = 255; a = 255; }

      buf[o] = r; buf[o + 1] = g; buf[o + 2] = b; buf[o + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(buf, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export function buildIcons() {
  const outDir = path.join(PROJECT_ROOT, 'build');
  fs.mkdirSync(outDir, { recursive: true });
  const png256 = makePng(256);
  fs.writeFileSync(path.join(outDir, 'icon.png'), png256);
  fs.writeFileSync(path.join(outDir, 'icon-256.png'), png256);
  fs.writeFileSync(path.join(outDir, 'icon-32.png'), makePng(32));

  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const pngs = sizes.map((s) => (s === 256 ? png256 : makePng(s)));
  const header = Buffer.alloc(6 + 16 * sizes.length);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  sizes.forEach((s, i) => {
    const o = 6 + i * 16;
    header[o] = s === 256 ? 0 : s;
    header[o + 1] = s === 256 ? 0 : s;
    header[o + 2] = 0; header[o + 3] = 0;
    header.writeUInt16LE(1, o + 4); header.writeUInt16LE(32, o + 6);
    header.writeUInt32LE(pngs[i].length, o + 8);
    header.writeUInt32LE(offset, o + 12);
    offset += pngs[i].length;
  });
  fs.writeFileSync(path.join(outDir, 'icon.ico'), Buffer.concat([header, ...pngs]));
  return outDir;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('make-icons.mjs')) {
  const dir = buildIcons();
  console.log(`Icons generated in ${dir}`);
}
