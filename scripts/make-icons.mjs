/**
 * SIGHTLINE — icon generator.
 *
 * Draws the Sightline mark (a violet aperture) at every size the platforms
 * want, with no image dependencies: a tiny anti-aliased renderer plus a
 * hand-rolled PNG and ICO writer.
 */
import { deflateSync, crc32 } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'build', 'icons');
mkdirSync(OUT, { recursive: true });

/* ---------- PNG writer ---------- */
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
}
function png(size, rgba) {
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ---------- the mark ---------- */
const SS = 4; // supersampling factor, for clean edges

const mix = (a, b, t) => a + (b - a) * t;
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

/** Signed-distance of a point to a rounded square, for the app tile. */
function roundedSquare(x, y, half, r) {
  const dx = Math.max(Math.abs(x) - (half - r), 0);
  const dy = Math.max(Math.abs(y) - (half - r), 0);
  return Math.hypot(dx, dy) - r;
}

function render(size, { tile = true } = {}) {
  const S = size * SS;
  const out = Buffer.alloc(size * size * 4);
  const acc = new Float64Array(size * size * 4);

  const c = S / 2;
  const half = S / 2 - (tile ? S * 0.055 : 0);
  const radius = half * 0.46;          // iOS/macOS-ish squircle corner
  const irisR = S * 0.30;
  const ringW = S * 0.052;
  const pupilR = S * 0.135;

  for (let py = 0; py < S; py++) {
    for (let px = 0; px < S; px++) {
      const x = px + 0.5 - c, y = py + 0.5 - c;
      let r = 0, g = 0, b = 0, a = 0;

      if (tile) {
        const d = roundedSquare(x, y, half, radius);
        const cov = clamp01(0.5 - d);
        if (cov > 0) {
          // diagonal violet gradient, lighter top-left
          const t = clamp01((x + y) / (2 * half) * 0.5 + 0.5);
          r = mix(176, 109, t); g = mix(150, 40, t); b = mix(253, 217, t);
          a = cov;
          // inner top highlight
          const hi = clamp01(1 - (y + half) / (half * 0.55)) * 0.16;
          r = mix(r, 255, hi); g = mix(g, 255, hi); b = mix(b, 255, hi);
        }
      }

      const dist = Math.hypot(x, y);

      // the aperture ring
      const ringCov = clamp01(0.5 + (ringW / 2 - Math.abs(dist - irisR)));
      if (ringCov > 0) {
        const rr = tile ? 246 : 196, gg = tile ? 243 : 171, bb = tile ? 255 : 254;
        r = mix(r, rr, ringCov); g = mix(g, gg, ringCov); b = mix(b, bb, ringCov);
        a = Math.max(a, ringCov);
      }

      // the pupil
      const pupilCov = clamp01(0.5 + (pupilR - dist));
      if (pupilCov > 0) {
        const pr = tile ? 10 : 167, pg = tile ? 8 : 139, pb = tile ? 18 : 250;
        r = mix(r, pr, pupilCov); g = mix(g, pg, pupilCov); b = mix(b, pb, pupilCov);
        a = Math.max(a, pupilCov);
      }

      // downsample into the destination pixel
      const ox = (px / SS) | 0, oy = (py / SS) | 0;
      const i = (oy * size + ox) * 4;
      acc[i] += r * a; acc[i + 1] += g * a; acc[i + 2] += b * a; acc[i + 3] += a;
    }
  }

  const n = SS * SS;
  for (let i = 0; i < size * size; i++) {
    const j = i * 4;
    const alpha = acc[j + 3] / n;
    out[j + 3] = Math.round(clamp01(alpha) * 255);
    if (alpha > 0) {
      // acc holds premultiplied 0-255 channels; un-premultiply, then clamp.
      const ch = (v) => Math.round(Math.min(255, Math.max(0, v / n / alpha)));
      out[j] = ch(acc[j]); out[j + 1] = ch(acc[j + 1]); out[j + 2] = ch(acc[j + 2]);
    }
  }
  return out;
}

/* ---------- ICO writer (PNG-compressed entries, Vista+) ---------- */
function ico(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(entries.length, 4);
  const dir = Buffer.alloc(16 * entries.length);
  let offset = 6 + dir.length;
  const blobs = [];
  entries.forEach((e, i) => {
    const o = i * 16;
    dir[o] = e.size >= 256 ? 0 : e.size;
    dir[o + 1] = e.size >= 256 ? 0 : e.size;
    dir[o + 2] = 0; dir[o + 3] = 0;
    dir.writeUInt16LE(1, o + 4);       // colour planes
    dir.writeUInt16LE(32, o + 6);      // bits per pixel
    dir.writeUInt32LE(e.data.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += e.data.length;
    blobs.push(e.data);
  });
  return Buffer.concat([header, dir, ...blobs]);
}

/* ---------- emit ---------- */
const SIZES = [16, 24, 32, 48, 64, 128, 256, 512, 1024];
const made = {};
for (const s of SIZES) {
  const data = png(s, render(s));
  made[s] = data;
  writeFileSync(join(OUT, `icon-${s}.png`), data);
}
writeFileSync(join(OUT, 'icon.png'), made[512]);
writeFileSync(join(OUT, 'icon.ico'), ico([16, 24, 32, 48, 64, 128, 256].map((s) => ({ size: s, data: made[s] }))));

// the flat mark used inside the UI (no tile, transparent background)
writeFileSync(join(OUT, 'mark-512.png'), png(512, render(512, { tile: false })));

console.log(`icons → ${OUT}`);
console.log(`  ${SIZES.map((s) => `${s}px`).join(', ')}, icon.ico (7 sizes), mark-512.png`);
