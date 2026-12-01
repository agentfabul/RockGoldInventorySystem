'use strict';
/**
 * Generates build/icon.png (512px) and build/icon.ico (16–256px, PNG-compressed entries)
 * by rendering an SVG with Electron. Run with: npm run icon
 */
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow } = require('electron');

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
  <rect x="8" y="8" width="240" height="240" rx="56" fill="#245C45"/>
  <path d="M128 52 L200 88 L200 168 L128 204 L56 168 L56 88 Z" fill="#F5F0E6"/>
  <path d="M128 52 L200 88 L128 124 L56 88 Z" fill="#E8F0EA"/>
  <path d="M128 124 L128 204" stroke="#245C45" stroke-width="10"/>
  <path d="M56 88 L128 124 L200 88" fill="none" stroke="#245C45" stroke-width="10" stroke-linejoin="round"/>
  <path d="M92 70 L164 106" stroke="#C98A0B" stroke-width="14" stroke-linecap="round"/>
  <circle cx="186" cy="186" r="34" fill="#C98A0B" stroke="#245C45" stroke-width="8"/>
  <path d="M170 186 l11 11 l20 -22" fill="none" stroke="#fff" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

const out = path.join(__dirname, '..', 'build');
app.disableHardwareAcceleration();

async function render(win, size) {
  const html = `<html><body style="margin:0;background:transparent"><img src="data:image/svg+xml;base64,${Buffer.from(SVG).toString('base64')}" width="${size}" height="${size}"></body></html>`;
  win.setContentSize(size, size);
  await win.loadURL(`data:text/html;base64,${Buffer.from(html).toString('base64')}`);
  await new Promise((r) => setTimeout(r, 150));
  const img = await win.webContents.capturePage({ x: 0, y: 0, width: size, height: size });
  return img.resize({ width: size, height: size, quality: 'best' }).toPNG();
}

function ico(pngs) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(pngs.length, 4);
  const dir = Buffer.alloc(16 * pngs.length);
  let offset = 6 + dir.length;
  pngs.forEach(({ size, buf }, i) => {
    const o = i * 16;
    dir.writeUInt8(size >= 256 ? 0 : size, o); dir.writeUInt8(size >= 256 ? 0 : size, o + 1);
    dir.writeUInt8(0, o + 2); dir.writeUInt8(0, o + 3); dir.writeUInt16LE(1, o + 4); dir.writeUInt16LE(32, o + 6);
    dir.writeUInt32LE(buf.length, o + 8); dir.writeUInt32LE(offset, o + 12);
    offset += buf.length;
  });
  return Buffer.concat([header, dir, ...pngs.map((p) => p.buf)]);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, frame: false, transparent: true, useContentSize: true, webPreferences: { offscreen: true } });
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'icon.png'), await render(win, 512));
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const pngs = [];
  for (const s of sizes) pngs.push({ size: s, buf: await render(win, s) });
  fs.writeFileSync(path.join(out, 'icon.ico'), ico(pngs));
  fs.writeFileSync(path.join(out, 'icon.svg'), SVG);
  console.log('Icons written to build/');
  app.exit(0);
});
