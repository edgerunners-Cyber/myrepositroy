import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const toolRoot = 'D:\\codex\\tools\\tiktok-shop-ocr';
const require = createRequire(path.join(toolRoot, 'package.json'));
const sharp = require('sharp');
const OcrModule = require('@gutenye/ocr-node');
const Ocr = OcrModule.default ?? OcrModule;
const imagePath = process.argv[2];

function parse(result) {
  const compact = result.texts.map((line) => line.text).join('').replace(/\s+/g, '');
  const protocol = compact.indexOf('://');
  const prefix = protocol >= 0 ? compact.slice(0, protocol - 5) : '';
  const creds = prefix.match(/^([a-z0-9]{13})([a-f0-9]{40})$/);
  const codes = {};
  for (const match of compact.matchAll(/\b(ROW_[A-Za-z0-9_-]+)&locale=zh-CN&shop_region=([A-Z]{2})/g)) {
    codes[match[2]] = match[1];
  }
  return { appKey: creds?.[1], secret: creds?.[2], codes };
}

function mismatchPositions(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return null;
  const positions = [];
  const max = Math.max(a.length, b.length);
  for (let index = 0; index < max; index += 1) {
    if (a[index] !== b[index]) positions.push(index);
  }
  return positions;
}

const metadata = await sharp(imagePath).metadata();
const width = metadata.width;
const nonce = crypto.randomBytes(6).toString('hex');
const tempRoot = 'D:\\codex\\temp';
const specs = [
  ['rgb2', (p) => p.removeAlpha().toColourspace('srgb').resize({ width: width * 2 }).sharpen()],
  ['rgb3', (p) => p.removeAlpha().toColourspace('srgb').resize({ width: width * 3 }).sharpen()],
  ['rgb4', (p) => p.removeAlpha().toColourspace('srgb').resize({ width: width * 4 }).sharpen()],
  ['contrast2', (p) => p.removeAlpha().toColourspace('srgb').resize({ width: width * 2 }).linear(1.25, -18)],
  ['contrast3', (p) => p.removeAlpha().toColourspace('srgb').resize({ width: width * 3 }).linear(1.25, -18)],
];
const temporaryFiles = [];
const ocr = await Ocr.create();
try {
  const original = parse(await ocr.detect(imagePath));
  const rows = [];
  for (const [name, transform] of specs) {
    const target = path.join(tempRoot, `tiktok-ocr-${nonce}-${name}.png`);
    await transform(sharp(imagePath)).png().toFile(target);
    temporaryFiles.push(target);
    const candidate = parse(await ocr.detect(target));
    rows.push({
      variant: name,
      appKeyMatches: candidate.appKey === original.appKey,
      secretMatches: candidate.secret === original.secret,
      MYLength: candidate.codes.MY?.length ?? 0,
      MYMismatches: mismatchPositions(original.codes.MY, candidate.codes.MY)?.length ?? null,
      SGLength: candidate.codes.SG?.length ?? 0,
      SGMismatches: mismatchPositions(original.codes.SG, candidate.codes.SG)?.length ?? null,
    });
  }
  console.log(JSON.stringify({
    original: {
      appKeyPresent: Boolean(original.appKey),
      secretPresent: Boolean(original.secret),
      MYLength: original.codes.MY?.length ?? 0,
      SGLength: original.codes.SG?.length ?? 0,
    },
    variants: rows,
  }));
} finally {
  for (const file of temporaryFiles) {
    try { fs.unlinkSync(file); } catch {}
  }
}
process.exit(0);
