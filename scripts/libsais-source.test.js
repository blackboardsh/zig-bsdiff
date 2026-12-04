import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { ensureLibsaisSource, libsaisBuildKey, validateLibsaisSource } from './libsais-source.js';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

function fixture(t) {
  // Exercise real tar/file operations without depending on the network or Zig.
  const root = mkdtempSync(join(tmpdir(), "libsais source test ' "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'vendors with spaces', 'libsais');
  const commit = '0123456789abcdef0123456789abcdef01234567';
  const version = '2.12.3';
  const files = {
    'libsais.h': { path: 'include/libsais.h', contents: `#define LIBSAIS_VERSION_STRING "${version}"\n` },
    'libsais64.h': { path: 'include/libsais64.h', contents: `#define LIBSAIS64_VERSION_STRING "${version}"\n` },
    'libsais.c': { path: 'src/libsais.c', contents: 'int libsais(void) { return 0; }\n' },
    'libsais64.c': { path: 'src/libsais64.c', contents: 'int libsais64(void) { return 0; }\n' },
    LICENSE: { path: 'LICENSE', contents: 'fixture license\n' },
    VERSION: { path: 'VERSION', contents: `${version}\n` },
  };
  const tree = join(root, 'archive tree');
  for (const { path, contents } of Object.values(files)) {
    const destination = join(tree, `libsais-${commit}`, path);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, contents);
  }
  const archive = join(root, 'fixture archive.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', tree, `libsais-${commit}`]);
  const source = {
    version,
    commit,
    archiveSha256: hash(readFileSync(archive)),
    files: Object.fromEntries(Object.entries(files).map(([name, { path, contents }]) => [name, { path, sha256: hash(contents) }])),
  };
  let downloads = 0;
  const download = (url, destination) => {
    assert.equal(url, `https://codeload.github.com/IlyaGrebnov/libsais/tar.gz/${commit}`);
    downloads++;
    copyFileSync(archive, destination);
  };
  return { root, directory, source, download, downloads: () => downloads };
}

test('replaces a legacy source/cache with the verified pin, including paths with spaces', (t) => {
  const f = fixture(t);
  mkdirSync(f.directory, { recursive: true });
  writeFileSync(join(f.directory, 'libsais.h'), '#define LIBSAIS_VERSION_STRING "2.8.6"\n');
  writeFileSync(join(f.directory, 'libsais.a'), 'old archive');
  writeFileSync(join(f.directory, '.build-target'), 'aarch64-linux:0.17.0:2.8.6');
  assert.equal(ensureLibsaisSource(f.directory, f), true);
  assert.equal(f.downloads(), 1);
  validateLibsaisSource(f.directory, f.source);
  assert.equal(existsSync(join(f.directory, 'libsais.a')), false);
  assert.equal(existsSync(join(f.directory, '.build-target')), false);
  assert.equal(readFileSync(join(f.directory, 'LICENSE'), 'utf8'), 'fixture license\n');
  assert.deepEqual(readdirSync(dirname(f.directory)), ['libsais']);
});

test('reuses unchanged files without a download, and refreshes tampered sources despite a cache stamp', (t) => {
  const f = fixture(t);
  ensureLibsaisSource(f.directory, f);
  writeFileSync(join(f.directory, '.build-target'), 'pretend this cache is current');
  writeFileSync(join(f.directory, 'libsais.a'), 'compiled archive');
  assert.equal(ensureLibsaisSource(f.directory, f), false);
  assert.equal(f.downloads(), 1);
  assert.equal(readFileSync(join(f.directory, 'libsais.a'), 'utf8'), 'compiled archive');
  writeFileSync(join(f.directory, 'libsais64.c'), 'modified source');
  assert.equal(ensureLibsaisSource(f.directory, f), true);
  assert.equal(f.downloads(), 2);
  validateLibsaisSource(f.directory, f.source);
  assert.equal(existsSync(join(f.directory, 'libsais.a')), false);
});

test('a bad archive fails closed and preserves the previous source and compiled cache', (t) => {
  const f = fixture(t);
  ensureLibsaisSource(f.directory, f);
  writeFileSync(join(f.directory, 'libsais.a'), 'previous compiled archive');
  writeFileSync(join(f.directory, 'libsais64.c'), 'previous source');
  const download = (_url, destination) => writeFileSync(destination, 'corrupt archive');
  assert.throws(() => ensureLibsaisSource(f.directory, { source: f.source, download }), /archive checksum mismatch/);
  assert.equal(readFileSync(join(f.directory, 'libsais64.c'), 'utf8'), 'previous source');
  assert.equal(readFileSync(join(f.directory, 'libsais.a'), 'utf8'), 'previous compiled archive');
  assert.deepEqual(readdirSync(dirname(f.directory)), ['libsais']);
});

test('a verified archive with an unexpected source checksum is rejected before replacement', (t) => {
  const f = fixture(t);
  ensureLibsaisSource(f.directory, f);
  const original = readFileSync(join(f.directory, 'libsais.c'), 'utf8');
  const source = structuredClone(f.source);
  source.files['libsais.c'].sha256 = '0'.repeat(64);
  assert.throws(() => ensureLibsaisSource(f.directory, { ...f, source }), /source checksum mismatch: libsais.c/);
  assert.equal(readFileSync(join(f.directory, 'libsais.c'), 'utf8'), original);
  assert.deepEqual(readdirSync(dirname(f.directory)), ['libsais']);
});

test('the declared version must match both VERSION and the headers', (t) => {
  const f = fixture(t);
  ensureLibsaisSource(f.directory, f);
  assert.throws(() => validateLibsaisSource(f.directory, { ...f.source, version: '2.8.6' }), /source version mismatch/);
  const source = structuredClone(f.source);
  const oldHeader = '#define LIBSAIS64_VERSION_STRING "2.8.6"\n';
  writeFileSync(join(f.directory, 'libsais64.h'), oldHeader);
  source.files['libsais64.h'].sha256 = hash(oldHeader);
  assert.throws(() => validateLibsaisSource(f.directory, source), /source version mismatch: libsais64.h/);
});

test('a failed download leaves the previous source intact and cleans up staging', (t) => {
  const f = fixture(t);
  mkdirSync(f.directory, { recursive: true });
  writeFileSync(join(f.directory, 'libsais.h'), 'old source');
  const download = (_url, destination) => {
    writeFileSync(destination, 'partial download');
    throw new Error('network unavailable');
  };
  assert.throws(() => ensureLibsaisSource(f.directory, { source: f.source, download }), /network unavailable/);
  assert.equal(readFileSync(join(f.directory, 'libsais.h'), 'utf8'), 'old source');
  assert.deepEqual(readdirSync(dirname(f.directory)), ['libsais']);
});

test('build identity changes for target, compiler, source, flags, and either wrapper file', (t) => {
  const f = fixture(t);
  const wrapperDir = join(f.root, 'wrapper with spaces');
  mkdirSync(wrapperDir);
  writeFileSync(join(wrapperDir, 'zig_wrapper.c'), 'wrapper source');
  writeFileSync(join(wrapperDir, 'zig_wrapper.h'), 'wrapper header');
  const options = { target: 'aarch64-linux', zigVersion: '0.17.0', cflags: ['-target', 'aarch64-linux', '-mcpu=baseline', '-c', '-O3', '-std=c99'], wrapperDir, source: f.source };
  const initial = libsaisBuildKey(options);
  assert.equal(libsaisBuildKey(options), initial);
  for (const changed of [
    { target: 'x86_64-linux' },
    { zigVersion: '0.18.0' },
    { source: { ...f.source, commit: '1'.repeat(40) } },
    { cflags: [...options.cflags, '-DLIBSAIS_OPENMP'] },
  ]) assert.notEqual(libsaisBuildKey({ ...options, ...changed }), initial);
  writeFileSync(join(wrapperDir, 'zig_wrapper.c'), 'new wrapper source');
  const changedC = libsaisBuildKey(options);
  assert.notEqual(changedC, initial);
  writeFileSync(join(wrapperDir, 'zig_wrapper.h'), 'new wrapper header');
  assert.notEqual(libsaisBuildKey(options), changedC);
});

test('backend and static runtime identity invalidate the compiled libsais cache', (t) => {
  const f = fixture(t);
  const wrapperDir = join(f.root, 'backend wrapper');
  mkdirSync(wrapperDir);
  writeFileSync(join(wrapperDir, 'zig_wrapper.c'), 'wrapper source');
  writeFileSync(join(wrapperDir, 'zig_wrapper.h'), 'wrapper header');
  const options = { target: 'aarch64-linux', zigVersion: '0.17.0', cflags: ['-O3'], wrapperDir, source: f.source };
  const serial = libsaisBuildKey(options);
  assert.equal(libsaisBuildKey({ ...options, backend: { name: 'serial' }, runtime: null }), serial);
  const backend = { name: 'openmp', runtimeTarget: 'aarch64-linux', runtimeDirectory: 'vendors/openmp/aarch64-linux' };
  const parallel = libsaisBuildKey({ ...options, backend });
  assert.notEqual(parallel, serial);
  const runtime = { key: 'runtime-build-a', files: { 'lib/libomp.a': 'archive-a', 'include/omp.h': 'header-a' } };
  const linked = libsaisBuildKey({ ...options, backend, runtime });
  assert.notEqual(linked, parallel);
  assert.equal(libsaisBuildKey({ ...options, backend, runtime: structuredClone(runtime) }), linked);
  assert.notEqual(libsaisBuildKey({ ...options, backend, runtime: { ...runtime, key: 'runtime-build-b' } }), linked);
  assert.notEqual(libsaisBuildKey({ ...options, backend, runtime: { ...runtime, files: { ...runtime.files, 'lib/libomp.a': 'archive-b' } } }), linked);
});
