#!/usr/bin/env node
/**
 * Generates crisp EchoRelay desktop app & tray icons (PNG / ICO / ICNS)
 * from pure geometric vector rendering with zero external npm dependencies.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const iconsDir = join(repoRoot, "apps", "desktop", "src-tauri", "icons");
mkdirSync(iconsDir, { recursive: true });

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([lenBuf, body, crcBuf]);
}

function encodeRgbaPng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function renderEchoRelayIcon(size, trayMode = false) {
  const buf = Buffer.alloc(size * size * 4);
  const cx = size / 2;
  const cy = size / 2;
  const r = size * (trayMode ? 0.44 : 0.43);
  const corner = size * 0.22;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const nx = x + 0.5;
      const ny = y + 0.5;

      // Rounded squircle distance
      const dx = Math.max(Math.abs(nx - cx) - (r - corner), 0);
      const dy = Math.max(Math.abs(ny - cy) - (r - corner), 0);
      const dist = Math.hypot(dx, dy) - corner;
      const alphaBg = Math.max(0, Math.min(1, 0.5 - dist));
      if (alphaBg <= 0) continue;

      // Dark slate editorial rounded square background
      let cr = trayMode ? 24 : 15;
      let cg = trayMode ? 24 : 23;
      let cb = trayMode ? 27 : 42;
      let ca = alphaBg;

      // Inner white speech/relay bubble + emerald relay pulse dot
      const bx = (nx - cx) / size;
      const by = (ny - cy) / size;

      // Speech bubble pill centered slightly left-up
      const inBubble =
        bx >= -0.24 &&
        bx <= 0.22 &&
        by >= -0.17 &&
        by <= 0.14 &&
        Math.hypot(
          Math.max(Math.abs(bx + 0.01) - 0.12, 0),
          Math.max(Math.abs(by + 0.015) - 0.045, 0),
        ) <= 0.11;

      // Small tail
      const inTail =
        bx >= -0.18 &&
        bx <= -0.04 &&
        by >= 0.11 &&
        by <= 0.22 &&
        bx + by <= 0.06 &&
        -bx + by <= 0.34;

      // Top-right emerald signal dot
      const dotDist = Math.hypot(bx - 0.21, by + 0.19);
      const inDot = dotDist <= 0.095;

      if (inDot) {
        cr = 16;
        cg = 185;
        cb = 129;
        ca = Math.max(ca, Math.min(1, (0.105 - dotDist) * size));
      } else if (inBubble || inTail) {
        cr = 255;
        cg = 255;
        cb = 255;
      }

      buf[idx] = cr;
      buf[idx + 1] = cg;
      buf[idx + 2] = cb;
      buf[idx + 3] = Math.round(ca * 255);
    }
  }
  return encodeRgbaPng(size, size, buf);
}

function encodeIco(pngBuffers) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // ICO
  header.writeUInt16LE(pngBuffers.length, 4);

  const entries = [];
  let offset = 6 + pngBuffers.length * 16;
  for (const { size, data } of pngBuffers) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += data.length;
    entries.push(entry);
  }
  return Buffer.concat([header, ...entries, ...pngBuffers.map((p) => p.data)]);
}

const p32 = renderEchoRelayIcon(32);
const p64 = renderEchoRelayIcon(64);
const p128 = renderEchoRelayIcon(128);
const p256 = renderEchoRelayIcon(256);
const p512 = renderEchoRelayIcon(512);
const pTray = renderEchoRelayIcon(44, true);

writeFileSync(join(iconsDir, "32x32.png"), p32);
writeFileSync(join(iconsDir, "128x128.png"), p128);
writeFileSync(join(iconsDir, "128x128@2x.png"), p256);
writeFileSync(join(iconsDir, "icon.png"), p512);
writeFileSync(join(iconsDir, "tray-icon.png"), pTray);
writeFileSync(
  join(iconsDir, "icon.ico"),
  encodeIco([
    { size: 32, data: p32 },
    { size: 64, data: p64 },
    { size: 128, data: p128 },
    { size: 256, data: p256 },
  ]),
);

// Build macOS .icns via native iconutil when available
if (process.platform === "darwin") {
  const iconsetDir = join(iconsDir, "icon.iconset");
  rmSync(iconsetDir, { recursive: true, force: true });
  mkdirSync(iconsetDir, { recursive: true });
  writeFileSync(join(iconsetDir, "icon_16x16.png"), renderEchoRelayIcon(16));
  writeFileSync(join(iconsetDir, "icon_16x16@2x.png"), p32);
  writeFileSync(join(iconsetDir, "icon_32x32.png"), p32);
  writeFileSync(join(iconsetDir, "icon_32x32@2x.png"), p64);
  writeFileSync(join(iconsetDir, "icon_128x128.png"), p128);
  writeFileSync(join(iconsetDir, "icon_128x128@2x.png"), p256);
  writeFileSync(join(iconsetDir, "icon_256x256.png"), p256);
  writeFileSync(join(iconsetDir, "icon_256x256@2x.png"), p512);
  writeFileSync(join(iconsetDir, "icon_512x512.png"), p512);
  execFileSync("iconutil", ["-c", "icns", iconsetDir, "-o", join(iconsDir, "icon.icns")]);
  rmSync(iconsetDir, { recursive: true, force: true });
}

console.log("[desktop-icons] Generated EchoRelay icons in", iconsDir, existsSync(join(iconsDir, "icon.icns")) ? "(including icon.icns)" : "");
