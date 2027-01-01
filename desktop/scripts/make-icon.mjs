#!/usr/bin/env node
// Draws acp's app icon from the "Message" mark (the letter a as a chat bubble,
// web/src/brand.ts) into desktop/build: icon.png, the full tile that Windows
// and Linux use, and icon.icns, macOS's tile with its usual margin and shadow.
// Node built-ins only; icon.icns needs macOS's iconutil.
//
//   node desktop/scripts/make-icon.mjs
//
// The mark is drawn from its shapes rather than its SVG path, so no SVG
// renderer is needed: on its 48-unit grid it is a circle of radius 19 at
// (23, 24), joined to a square reaching (42, 43) whose last corner is rounded
// by 3, with a hole of radius 7.5 at the circle's centre.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

const TILE = [0x2a, 0x30, 0x2d];
const MARK = [0xb2, 0xdf, 0xc1];
const build = path.join(import.meta.dirname, '..', 'build');

function inMark(x, y) {
  const d = Math.hypot(x - 23, y - 24);
  if (d < 7.5) return false;
  if (d <= 19) return true;
  if (x < 23 || x > 42 || y < 24 || y > 43) return false;
  return x <= 39 || y <= 40 || Math.hypot(x - 39, y - 40) <= 3;
}

function inRoundedSquare(x, y, left, size, radius) {
  const cx = Math.min(Math.max(x, left + radius), left + size - radius);
  const cy = Math.min(Math.max(y, left + radius), left + size - radius);
  return x >= left && x <= left + size && y >= left && y <= left + size && Math.hypot(x - cx, y - cy) <= radius;
}

/**
 * One square icon `size` pixels wide. The tile starts `inset` of the way in;
 * the mark's 38-unit width is `markShare` of the tile's width, centred.
 */
function draw(size, { inset, markShare, shadow }) {
  const left = size * inset, tile = size - 2 * left, radius = tile * 0.225;
  const unit = (tile * markShare) / 38;
  const samples = 4, step = 1 / samples;
  const cover = new Float32Array(size * size), mark = new Float32Array(size * size);
  for (let py = 0; py < size; py++) for (let px = 0; px < size; px++) {
    let inTile = 0, inInk = 0;
    for (let sy = 0; sy < samples; sy++) for (let sx = 0; sx < samples; sx++) {
      const x = px + (sx + 0.5) * step, y = py + (sy + 0.5) * step;
      if (!inRoundedSquare(x, y, left, tile, radius)) continue;
      inTile++;
      if (inMark(23 + (x - size / 2) / unit, 24 + (y - size / 2) / unit)) inInk++;
    }
    cover[py * size + px] = inTile / samples ** 2;
    mark[py * size + px] = inTile ? inInk / inTile : 0;
  }
  const rgba = Buffer.alloc(size * size * 4);
  const halo = shadow ? blurredShadow(cover, size) : null;
  for (let i = 0; i < size * size; i++) {
    const m = mark[i], a = cover[i];
    const colour = TILE.map((t, c) => t + (MARK[c] - t) * m);
    const s = halo ? halo[i] * (1 - a) : 0;
    const alpha = a + s;
    for (let c = 0; c < 3; c++) rgba[i * 4 + c] = Math.round(alpha ? (colour[c] * a) / alpha : 0);
    rgba[i * 4 + 3] = Math.round(alpha * 255);
  }
  return png(size, rgba);
}

/** A soft shadow below the tile, as macOS draws under its own icons. */
function blurredShadow(cover, size) {
  const offset = Math.round(size * 0.012), radius = Math.max(1, Math.round(size * 0.014));
  let a = new Float32Array(size * size);
  for (let y = offset; y < size; y++) for (let x = 0; x < size; x++) a[y * size + x] = cover[(y - offset) * size + x] * 0.32;
  for (let pass = 0; pass < 3; pass++) for (const horizontal of [true, false]) {
    const out = new Float32Array(size * size);
    for (let line = 0; line < size; line++) {
      let sum = 0;
      const at = i => (horizontal ? line * size + i : i * size + line);
      for (let i = -radius; i <= radius; i++) if (i >= 0 && i < size) sum += a[at(i)];
      for (let i = 0; i < size; i++) {
        out[at(i)] = sum / (2 * radius + 1);
        const add = i + radius + 1, drop = i - radius;
        if (add < size) sum += a[at(add)];
        if (drop >= 0) sum -= a[at(drop)];
      }
    }
    a = out;
  }
  return a;
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = crcTable[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function png(size, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// The full tile, for Windows and Linux.
fs.writeFileSync(path.join(build, 'icon.png'), draw(1024, { inset: 0, markShare: 0.5, shadow: false }));

// macOS's tile: 824 of 1024 pixels with a shadow. At 32 pixels and under the
// mark is drawn larger and without the shadow, so the a and its hole still
// read in a menu or a list.
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-icon-'));
const set = path.join(temp, 'acp.iconset');
// Removed however it ends, iconutil failing included.
try {
  fs.mkdirSync(set);
  for (const [name, size] of [['16x16', 16], ['16x16@2x', 32], ['32x32', 32], ['32x32@2x', 64], ['128x128', 128], ['128x128@2x', 256], ['256x256', 256], ['256x256@2x', 512], ['512x512', 512], ['512x512@2x', 1024]]) {
    const small = size <= 32;
    fs.writeFileSync(path.join(set, `icon_${name}.png`), draw(size, { inset: 100 / 1024, markShare: small ? 0.64 : 0.52, shadow: !small }));
  }
  execFileSync('iconutil', ['-c', 'icns', set, '-o', path.join(build, 'icon.icns')]);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
console.log('wrote desktop/build/icon.png and icon.icns');
