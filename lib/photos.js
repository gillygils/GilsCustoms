'use strict';

// Turns uploaded photos into a large WebP and a thumbnail. rotate() applies
// the phone's orientation, and sharp drops EXIF data (including GPS).

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');

async function savePhotos(files, dir, prefix) {
  const added = [];
  try {
    for (const file of files) {
      const name = `${prefix}-${crypto.randomBytes(6).toString('hex')}`;
      const full = await sharp(file.buffer)
        .rotate()
        .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 80 })
        .toFile(path.join(dir, `${name}.webp`));
      await sharp(file.buffer)
        .rotate()
        .resize({ width: 640, height: 640, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 74 })
        .toFile(path.join(dir, `${name}-t.webp`));
      added.push({ file: `${name}.webp`, thumb: `${name}-t.webp`, w: full.width, h: full.height });
    }
  } catch (e) {
    removePhotos(added, dir);
    throw e;
  }
  return added;
}

function removePhotos(images, dir) {
  for (const img of images) {
    for (const f of [img.file, img.thumb]) fs.rm(path.join(dir, f), { force: true }, () => {});
  }
}

module.exports = { savePhotos, removePhotos };
