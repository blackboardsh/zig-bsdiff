import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

// Pin the archive and its installed files independently. A cache marker is not
// evidence that the cached sources still match the version we intend to build.
export const LIBSAIS_SOURCE = {
  version: '2.12.3',
  commit: '9dfb327003f4fd62a649ff31e5538e7f7b734cba',
  archiveSha256: 'f3f4f792c1cb4e89aeab3c7393a0900201be41332b44f19426a2ffa0c5c456dc',
  files: {
    'libsais.h': { path: 'include/libsais.h', sha256: '93bca1ef1315724e967653021d6246bf3b2bfded20bea19303dfe4ee6f182e6a' },
    'libsais64.h': { path: 'include/libsais64.h', sha256: 'bbffcde748631a6fccd905690f2fd3874e67b45c312963904cbef8cf4f3499f0' },
    'libsais.c': { path: 'src/libsais.c', sha256: 'cdde9f0c3af4e17d34ca1ed4f0e45d40a6f00f2a9c35bd4d73b637465adc6c63' },
    'libsais64.c': { path: 'src/libsais64.c', sha256: 'b716bcb536178c866aac60492189c71e87dfb1eac85e1e93f5e5964516794e0d' },
    LICENSE: { path: 'LICENSE', sha256: 'e4abf9cd071e2e784ff04751fdf566ec4f1fe339bbef8bdcf6f56133f609a516' },
    VERSION: { path: 'VERSION', sha256: 'a9ffa3bcdfb1272b0523a00bc41141965facf6f975291f4112f3c52259657f74' },
  },
};

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function validateLibsaisSource(directory, source = LIBSAIS_SOURCE) {
  for (const [name, expected] of Object.entries(source.files)) {
    const file = join(directory, name);
    if (!lstatSync(file).isFile() || sha256(readFileSync(file)) !== expected.sha256) {
      throw new Error(`libsais source checksum mismatch: ${name}`);
    }
  }
  if (readFileSync(join(directory, 'VERSION'), 'utf8').trim() !== source.version) {
    throw new Error('libsais source version mismatch');
  }
  for (const [header, macro] of [['libsais.h', 'LIBSAIS'], ['libsais64.h', 'LIBSAIS64']]) {
    const version = readFileSync(join(directory, header), 'utf8')
      .match(new RegExp(`^#define\\s+${macro}_VERSION_STRING\\s+"([^"]+)"`, 'm'))?.[1];
    if (version !== source.version) throw new Error(`libsais source version mismatch: ${header}`);
  }
}

function downloadArchive(url, destination) {
  execFileSync('curl', ['--fail', '--location', '--retry', '3', '--output', destination, url], { stdio: 'inherit' });
}

// Stage and validate the entire replacement before moving the old cache. A
// failed download, checksum or extraction leaves the old checkout intact, but
// throws so that setup cannot compile or reuse it as the newly requested pin.
export function ensureLibsaisSource(directory, { source = LIBSAIS_SOURCE, download = downloadArchive } = {}) {
  try {
    validateLibsaisSource(directory, source);
    return false;
  } catch {
    // Legacy, incomplete and modified caches all require a verified refresh.
  }

  mkdirSync(dirname(directory), { recursive: true });
  const staging = mkdtempSync(join(dirname(directory), '.libsais-'));
  let preserveStaging = false;
  try {
    const archive = join(staging, 'source.tar.gz');
    download(`https://codeload.github.com/IlyaGrebnov/libsais/tar.gz/${source.commit}`, archive);
    if (sha256(readFileSync(archive)) !== source.archiveSha256) {
      throw new Error('libsais archive checksum mismatch');
    }

    const unpacked = join(staging, 'unpacked');
    const candidate = join(staging, 'candidate');
    mkdirSync(unpacked);
    mkdirSync(candidate);
    const prefix = `libsais-${source.commit}`;
    execFileSync('tar', ['-xzf', archive, '-C', unpacked,
      ...Object.values(source.files).map(({ path }) => `${prefix}/${path}`)], { stdio: 'inherit' });
    for (const [name, { path }] of Object.entries(source.files)) {
      copyFileSync(join(unpacked, prefix, path), join(candidate, name));
    }
    validateLibsaisSource(candidate, source);

    const backup = join(staging, 'previous');
    const hadPrevious = existsSync(directory);
    if (hadPrevious) renameSync(directory, backup);
    try {
      renameSync(candidate, directory);
    } catch (error) {
      if (hadPrevious) {
        try {
          renameSync(backup, directory);
        } catch (restoreError) {
          preserveStaging = true;
          throw new AggregateError([error, restoreError], `Could not restore libsais cache; previous files remain at ${backup}`);
        }
      }
      throw error;
    }
    return true;
  } finally {
    if (!preserveStaging) rmSync(staging, { recursive: true, force: true });
  }
}

export function libsaisBuildKey({ target, zigVersion, cflags, wrapperDir, source = LIBSAIS_SOURCE, backend = { name: 'serial' }, runtime = null }) {
  return JSON.stringify({
    schema: 2,
    target,
    zigVersion,
    source,
    cflags,
    backend,
    runtime,
    wrapper: Object.fromEntries(['zig_wrapper.c', 'zig_wrapper.h']
      .map((name) => [name, sha256(readFileSync(join(wrapperDir, name)))])),
  }, null, 2);
}
