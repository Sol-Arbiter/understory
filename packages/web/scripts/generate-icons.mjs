#!/usr/bin/env node
/**
 * Generates the PWA icons (knowledge-graph motif: a hub node with three
 * linked satellites, cyan/purple/green on the app's zinc-950 background)
 * as PNGs — dependency-free, using node:zlib only.
 *
 * Run once after changing the design:  node scripts/generate-icons.mjs
 * The generated files in public/icons/ are committed, so builds need no
 * tooling beyond vite.
 */
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const outDir = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "icons");
mkdirSync(outDir, { recursive: true });

// ── Minimal PNG encoder (8-bit truecolor RGB, filter 0) ─────────────────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function encodePNG(size, rgb) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor RGB
  const stride = 1 + size * 3;
  const raw = Buffer.alloc(size * stride);
  for (let y = 0; y < size; y++) {
    rgb.copy(raw, y * stride + 1, y * size * 3, (y + 1) * size * 3);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ── Drawing ──────────────────────────────────────────────────────────────
// Everything is specified on a 512×512 design grid and scaled to the target.

const BG = [9, 9, 11]; // zinc-950 — matches the app background
const LINK = [14, 116, 144]; // cyan-800
const HUB = [34, 211, 238]; // cyan-400
const SATELLITES = [
  { at: [-90, 167, 139, 250] }, // purple-400 (top)
  { at: [30, 52, 211, 153] }, // emerald-400 (lower right)
  { at: [150, 103, 232, 249] }, // cyan-300 (lower left)
];
const HUB_R = 62;
const SAT_R = 34;
const ORBIT = 150;
const LINK_W = 15;

/** Coverage (0..1) of a shape at distance d (px, negative = inside), 1px AA. */
const cover = (d) => Math.max(0, Math.min(1, 0.5 - d));

function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function render(size, { maskable = false } = {}) {
  const s = size / 512;
  const motif = maskable ? 0.72 : 1; // keep inside the maskable safe zone
  const cx = 256;
  const cy = 256;
  const sat = SATELLITES.map(({ at }) => {
    const [deg] = at;
    const rad = (deg * Math.PI) / 180;
    return {
      x: cx + ORBIT * motif * Math.cos(rad),
      y: cy + ORBIT * motif * Math.sin(rad),
      color: at.slice(1),
    };
  });

  const rgb = Buffer.alloc(size * size * 3);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      // Work in design coordinates.
      const x = px / s;
      const y = py / s;
      let r = BG[0];
      let g = BG[1];
      let b = BG[2];
      const blend = (color, alpha) => {
        r += (color[0] - r) * alpha;
        g += (color[1] - g) * alpha;
        b += (color[2] - b) * alpha;
      };
      // Links first (under the nodes), hub→each satellite.
      for (const v of sat) {
        blend(LINK, cover(segDist(x, y, cx, cy, v.x, v.y) - (LINK_W / 2) * motif));
      }
      // Satellites, then the hub on top.
      for (const v of sat) {
        blend(v.color, cover(Math.hypot(x - v.x, y - v.y) - SAT_R * motif));
      }
      blend(HUB, cover(Math.hypot(x - cx, y - cy) - HUB_R * motif));
      const i = (py * size + px) * 3;
      rgb[i] = Math.round(r);
      rgb[i + 1] = Math.round(g);
      rgb[i + 2] = Math.round(b);
    }
  }
  return encodePNG(size, rgb);
}

const files = [
  ["icon-512.png", 512, {}],
  ["icon-maskable-512.png", 512, { maskable: true }],
  ["icon-192.png", 192, {}],
  ["icon-180.png", 180, {}], // apple-touch-icon
];
for (const [name, size, opts] of files) {
  writeFileSync(join(outDir, name), render(size, opts));
  console.log(`wrote public/icons/${name}`);
}
