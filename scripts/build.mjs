import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const rootDir = resolve('.');
const distDir = join(rootDir, 'dist');
const assetsSrc = join(rootDir, 'assets');
const assetsDist = join(distDir, 'assets');

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

cpSync(join(rootDir, 'index.html'), join(distDir, 'index.html'));

if (existsSync(assetsSrc)) {
  cpSync(assetsSrc, assetsDist, { recursive: true });
}

const builtAssets = existsSync(assetsDist) ? readdirSync(assetsDist) : [];
console.log(`Built dist/index.html and ${builtAssets.length} asset(s) into ${distDir}`);
