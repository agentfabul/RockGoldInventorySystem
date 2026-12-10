'use strict';
/**
 * Generates build/icon.png (512px) and build/icon.ico (16–256px, PNG-compressed entries)
 * from the desktop icon artwork in build/app-icon.png (1024px, transparent outside the rounded tile):
 * the red Rock Gold box with the "R" seal on a dark rounded tile with a gold border.
 * Run with: npm run icon
 */
const fs = require('fs');
const path = require('path');
const { app, nativeImage } = require('electron');

const dir = path.join(__dirname, '..', 'build');
const SOURCE = path.join(dir, 'app-icon.png');

function ico(pngs) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(pngs.length, 4);
  const entries = Buffer.alloc(16 * pngs.length);
  let offset = 6 + entries.length;
  pngs.forEach(({ size, buf }, i) => {
    const o = i * 16;
    entries.writeUInt8(size >= 256 ? 0 : size, o); entries.writeUInt8(size >= 256 ? 0 : size, o + 1);
    entries.writeUInt8(0, o + 2); entries.writeUInt8(0, o + 3); entries.writeUInt16LE(1, o + 4); entries.writeUInt16LE(32, o + 6);
    entries.writeUInt32LE(buf.length, o + 8); entries.writeUInt32LE(offset, o + 12);
    offset += buf.length;
  });
  return Buffer.concat([header, entries, ...pngs.map((p) => p.buf)]);
}

app.whenReady().then(() => {
  const src = nativeImage.createFromPath(SOURCE);
  if (src.isEmpty()) {
    console.error(`Could not read ${SOURCE}`);
    app.exit(1);
    return;
  }
  const at = (size) => src.resize({ width: size, height: size, quality: 'best' }).toPNG();
  fs.writeFileSync(path.join(dir, 'icon.png'), at(512));
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  fs.writeFileSync(path.join(dir, 'icon.ico'), ico(sizes.map((size) => ({ size, buf: at(size) }))));
  console.log('Icons written to build/ from build/app-icon.png');
  app.exit(0);
});
