#!/usr/bin/env node
/**
 * Package binaries for npm distribution
 * Copies the built binaries from zig-out/bin to dist/
 */

import { mkdir, copyFile, access, readFile, rm } from 'fs/promises';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { createHash } from 'node:crypto';
import { libsaisBackend } from './build-backend.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = join(__dirname, '..');

const platform = process.platform;
const binExt = platform === 'win32' ? '.exe' : '';

async function packageBinaries() {
  const distDir = join(rootDir, 'dist');
  const zigOutBin = join(rootDir, 'zig-out', 'bin');

  // Create dist directory
  await mkdir(distDir, { recursive: true });

  // Copy binaries
  const binaries = ['bsdiff', 'bspatch'];

  for (const bin of binaries) {
    const src = join(zigOutBin, bin + binExt);
    const dest = join(distDir, bin + binExt);

    try {
      await access(src);
      await copyFile(src, dest);
      console.log(`Copied ${bin}${binExt} to dist/`);
    } catch (err) {
      console.error(`Warning: Could not copy ${bin}${binExt}:`, err.message);
      throw new Error(`Failed to package ${bin}${binExt}. Make sure to run 'npm run build:release' first.`);
    }
  }

  await copyFile(join(rootDir, 'vendors', 'libsais', 'LICENSE'), join(distDir, 'LICENSE.libsais'));
  const build = JSON.parse(await readFile(join(rootDir, 'vendors', 'libsais', '.build-target'), 'utf8'));
  if (JSON.stringify(build.backend) !== JSON.stringify(libsaisBackend(build.target))) {
    throw new Error('Suffix backend does not match the compiled target');
  }
  const openmpLicense = join(distDir, 'LICENSE.openmp');
  if (build.backend?.name === 'openmp') {
    const source = join(rootDir, build.backend.runtimeDirectory, 'LICENSE.TXT');
    const hash = createHash('sha256').update(await readFile(source)).digest('hex');
    if (hash !== build.runtime?.files?.['LICENSE.TXT']) throw new Error('OpenMP license does not match the compiled runtime');
    await copyFile(source, openmpLicense);
  } else if (build.backend?.name === 'serial') {
    await rm(openmpLicense, { force: true });
  } else {
    throw new Error('Missing suffix backend in build receipt; run setup before packaging');
  }

  console.log('Binaries packaged successfully!');
}

packageBinaries().catch(err => {
  console.error('Error packaging binaries:', err);
  process.exit(1);
});
