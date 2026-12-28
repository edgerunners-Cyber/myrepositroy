import { createRequire } from 'node:module';
import path from 'node:path';

const toolRoot = 'D:\\codex\\tools\\tiktok-shop-ocr';
const require = createRequire(path.join(toolRoot, 'package.json'));
const Ocr = require('@gutenye/ocr-node').default ?? require('@gutenye/ocr-node');

const imagePath = process.argv[2];
const ocr = await Ocr.create();
const result = await ocr.detect(imagePath);
const compact = result.texts.map((line) => line.text).join('').replace(/\s+/g, '');
const authorizations = [];
for (const match of compact.matchAll(/\b(ROW_[A-Za-z0-9_-]+)&locale=zh-CN&shop_region=([A-Z]{2})/g)) {
  authorizations.push({ code: match[1], region: match[2] });
}
const prefix = compact.slice(0, compact.indexOf('://'));
console.log(JSON.stringify({
  compactLength: compact.length,
  prefixLength: prefix.length,
  prefixClasses: prefix.replace(/[a-z]/g, 'a').replace(/[A-Z]/g, 'A').replace(/\d/g, '9'),
  authorizations: authorizations.map((item) => ({ length: item.code.length, region: item.region })),
  compactShape: compact.replace(/[A-Za-z0-9]/g, 'x'),
  lines: result.texts.map((line) => ({
    length: line.text.length,
    score: Number(line.score?.toFixed?.(4) ?? 0),
    top: Math.round(line.frame?.top ?? 0),
    shape: line.text.replace(/[A-Za-z0-9]/g, 'x'),
  })),
}));
