import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const projectRoot = path.resolve(__dirname, '..');
export const platformRoot =
  process.env.TIKTOK_SHOP_PLATFORM_HOME?.trim() ||
  'D:\\codex\\app-data\\tiktok-shop-platform';

export const paths = {
  platformRoot,
  objects: path.join(platformRoot, 'objects', 'sha256'),
  manifests: path.join(platformRoot, 'manifests', 'responses'),
  runtime: path.join(platformRoot, 'runtime'),
  logs: path.join(platformRoot, 'logs'),
  exports: path.join(platformRoot, 'exports'),
  parquet: path.join(platformRoot, 'exports', 'parquet'),
};

export function ensurePlatformDirectories() {
  for (const target of Object.values(paths)) {
    fs.mkdirSync(target, { recursive: true });
  }
}

