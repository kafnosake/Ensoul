'use strict';
const fs = require('fs');
const path = require('path');
let cached = null;
let stamp = '';
let dimensions = null;
module.exports = function material() {
  const { screen, nativeImage } = require('electron');
  const displays = screen.getAllDisplays().map(display => display.bounds);
  if (process.platform !== 'win32') return { image: null, displays };
  const koffi = require('koffi');
  const spi = koffi.load('user32.dll').func('bool SystemParametersInfoW(uint32_t action, uint32_t param, void *buffer, uint32_t flags)');
  const buffer = Buffer.alloc(65536);
  let file = spi(0x73, 32768, buffer, 0) ? buffer.toString('utf16le').split('\0')[0] : '';
  if (!file || !fs.existsSync(file)) file = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Themes', 'TranscodedWallpaper');
  if (!fs.existsSync(file)) return { image: null, displays };
  const stat = fs.statSync(file);
  const nextStamp = `${file}:${stat.mtimeMs}:${stat.size}`;
  if (nextStamp !== stamp) {
    const image = nativeImage.createFromPath(file);
    if (image.isEmpty()) return { image: null, displays };
    const size = image.getSize();
    const resized = size.width > 1920 ? image.resize({ width: 1920 }) : image;
    cached = `data:image/jpeg;base64,${resized.toJPEG(80).toString('base64')}`;
    dimensions = resized.getSize();
    stamp = nextStamp;
  }
  return { image: cached, displays, dimensions };
};
