// Generates the app icons as PNGs with no dependencies.
// Usage: node tools/make-icons.mjs   (writes into icons/)
import { deflateSync, crc32 } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';

const BG = [14, 16, 19];
const ARC = [141, 147, 156];
const GREEN = [76, 217, 100];

// Shapes in unit coordinates (0..1, y down). Returns the colour at (x, y).
function shade(x, y) {
  const cx = 0.5;
  const cy = 0.64;
  const dx = x - cx;
  const dy = y - cy;
  const r = Math.hypot(dx, dy);
  const angle = (Math.atan2(-dy, dx) * 180) / Math.PI; // 0 = right, 90 = up
  // needle: from the pivot straight up
  if (Math.abs(dx) < 0.028 && dy < 0 && dy > -0.36) return GREEN;
  if (r < 0.06) return GREEN;
  // scale arc from 30 to 150 degrees
  if (Math.abs(r - 0.33) < 0.03 && angle > 30 && angle < 150) return ARC;
  // ticks just outside the arc every 20 degrees from 30 to 150
  if (r > 0.37 && r < 0.43 && angle > 25 && angle < 155) {
    const nearest = 30 + Math.round((angle - 30) / 20) * 20;
    const off = ((angle - nearest) * Math.PI * r) / 180;
    if (Math.abs(off) < 0.012 && nearest >= 30 && nearest <= 150) return nearest === 90 ? GREEN : ARC;
  }
  return BG;
}

// Renders a size x size RGBA image with 4x4 supersampling. `scale` shrinks
// the artwork toward the centre (maskable icons keep it in the safe zone).
function render(size, scale) {
  const px = Buffer.alloc(size * size * 4);
  const n = 4;
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const sum = [0, 0, 0];
      for (let sj = 0; sj < n; sj++) {
        for (let si = 0; si < n; si++) {
          const u = ((i + (si + 0.5) / n) / size - 0.5) / scale + 0.5;
          const v = ((j + (sj + 0.5) / n) / size - 0.5) / scale + 0.5;
          const c = shade(u, v);
          sum[0] += c[0];
          sum[1] += c[1];
          sum[2] += c[2];
        }
      }
      const o = (j * size + i) * 4;
      px[o] = Math.round(sum[0] / (n * n));
      px[o + 1] = Math.round(sum[1] / (n * n));
      px[o + 2] = Math.round(sum[2] / (n * n));
      px[o + 3] = 255;
    }
  }
  return px;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const outDir = new URL('../icons/', import.meta.url);
mkdirSync(outDir, { recursive: true });
for (const size of [192, 512]) {
  writeFileSync(new URL(`icon-${size}.png`, outDir), png(size, render(size, 1)));
  writeFileSync(new URL(`maskable-${size}.png`, outDir), png(size, render(size, 0.72)));
}
console.log('icons written');
