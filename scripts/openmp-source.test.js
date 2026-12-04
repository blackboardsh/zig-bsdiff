import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { ensureOpenmpSource, treeSha256 } from './openmp-source.js';
import { parseOptions, shellQuote } from './setup-openmp.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "openmp source test ' $ "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prefix = 'llvm-fixture.src';
  const files = {
    'openmp/CMakeLists.txt': 'project(openmp C CXX ASM)\n',
    'openmp/runtime/src/kmp.cpp': 'int fixture(void) { return 0; }\n',
    'cmake/Modules/Helper.cmake': '# fixture helper\n',
    'LICENSE.TXT': 'fixture license\n',
  };
  const tree = join(root, 'archive tree');
  for (const [name, contents] of Object.entries(files)) {
    const destination = join(tree, prefix, name);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, contents);
  }
  const archive = join(root, 'fixture archive.tar.xz');
  execFileSync('tar', ['-cJf', archive, '-C', tree, prefix]);
  const source = {
    version: 'fixture', commit: 'a'.repeat(40), prefix,
    url: 'https://example.invalid/openmp-fixture.tar.xz',
    archiveSha256: hash(readFileSync(archive)),
    treeSha256: hash(JSON.stringify(Object.keys(files).sort().map(name => [name, hash(files[name])]))),
    members: ['openmp', 'cmake', 'LICENSE.TXT'],
  };
  const directory = join(root, 'vendors with spaces', 'source');
  let downloads = 0;
  const fetchArchive = (url, destination) => {
    assert.equal(url, source.url);
    downloads++;
    copyFileSync(archive, destination);
  };
  return { root, directory, archive, source, fetchArchive, downloads: () => downloads };
}

test('installs verified trees through paths with spaces and reuses them without downloading', (t) => {
  const f = fixture(t);
  assert.equal(ensureOpenmpSource(f.directory, f), true);
  assert.equal(f.downloads(), 1);
  assert.equal(treeSha256(f.directory), f.source.treeSha256);
  assert.equal(readFileSync(join(f.directory, 'LICENSE.TXT'), 'utf8'), 'fixture license\n');
  assert.equal(ensureOpenmpSource(f.directory, { ...f, fetchArchive: () => assert.fail('verified trees must be reused') }), false);
  assert.deepEqual(readdirSync(dirname(f.directory)), ['source']);
});

test('modified and unexpected files trigger verified refreshes', (t) => {
  const f = fixture(t);
  ensureOpenmpSource(f.directory, f);
  writeFileSync(join(f.directory, 'openmp', 'runtime', 'src', 'kmp.cpp'), 'modified source');
  assert.equal(ensureOpenmpSource(f.directory, f), true);
  assert.equal(f.downloads(), 2);
  assert.equal(treeSha256(f.directory), f.source.treeSha256);
  writeFileSync(join(f.directory, 'unexpected.cmake'), 'unverified extra file');
  assert.equal(ensureOpenmpSource(f.directory, f), true);
  assert.equal(f.downloads(), 3);
  assert.equal(treeSha256(f.directory), f.source.treeSha256);
});

test('a caller-provided archive is verified and used without a download', (t) => {
  const f = fixture(t);
  const options = { source: f.source, archivePath: f.archive, fetchArchive: () => assert.fail('local archive must not download') };
  assert.equal(ensureOpenmpSource(f.directory, options), true);
  assert.equal(treeSha256(f.directory), f.source.treeSha256);
  assert.equal(ensureOpenmpSource(f.directory, options), false);
});

test('an archive checksum failure preserves the previous tree and removes staging', (t) => {
  const f = fixture(t);
  ensureOpenmpSource(f.directory, f);
  const previousSource = join(f.directory, 'openmp', 'runtime', 'src', 'kmp.cpp');
  writeFileSync(previousSource, 'previous source remains on failure');
  const previousHash = treeSha256(f.directory);
  const fetchArchive = (_url, destination) => writeFileSync(destination, 'corrupt archive');
  assert.throws(() => ensureOpenmpSource(f.directory, { source: f.source, fetchArchive }), /archive checksum mismatch/);
  assert.equal(treeSha256(f.directory), previousHash);
  assert.equal(readFileSync(previousSource, 'utf8'), 'previous source remains on failure');
  assert.deepEqual(readdirSync(dirname(f.directory)), ['source']);
});

test('an archive with an unexpected source checksum fails before replacing the previous tree', (t) => {
  const f = fixture(t);
  ensureOpenmpSource(f.directory, f);
  const previousHash = treeSha256(f.directory);
  const source = { ...f.source, treeSha256: '0'.repeat(64) };
  assert.throws(() => ensureOpenmpSource(f.directory, { ...f, source }), /source tree checksum mismatch/);
  assert.equal(treeSha256(f.directory), previousHash);
  assert.deepEqual(readdirSync(dirname(f.directory)), ['source']);
});

test('a partial download failure preserves the old tree and cleans up staging', (t) => {
  const f = fixture(t);
  mkdirSync(f.directory, { recursive: true });
  writeFileSync(join(f.directory, 'previous.txt'), 'previous source');
  const fetchArchive = (_url, destination) => {
    writeFileSync(destination, 'partial archive');
    throw new Error('network unavailable');
  };
  assert.throws(() => ensureOpenmpSource(f.directory, { source: f.source, fetchArchive }), /network unavailable/);
  assert.equal(readFileSync(join(f.directory, 'previous.txt'), 'utf8'), 'previous source');
  assert.deepEqual(readdirSync(dirname(f.directory)), ['source']);
});

test('diagnostic options preserve file paths and validate target and parallelism', () => {
  assert.deepEqual(parseOptions(['--target=aarch64-linux']), { target: 'aarch64-linux', jobs: 4 });
  assert.deepEqual(parseOptions(['--target=x86_64-linux', '--jobs=2', '--archive=/path with spaces/archive.tar.xz', "--zig=/path with an apostrophe'/zig"]), {
    target: 'x86_64-linux', jobs: 2, archive: '/path with spaces/archive.tar.xz', zig: "/path with an apostrophe'/zig",
  });
  for (const args of [
    [], ['--target=aarch64-linux-gnu'], ['--target=aarch64-macos'], ['--target=aarch64-linux;echo injected'],
    ['--target=aarch64-linux', '--target=x86_64-linux'], ['--target=aarch64-linux', '--unknown=value'],
    ['--target=aarch64-linux', '--jobs'], ['--target=aarch64-linux', '--jobs='],
    ...['0', '-1', '65', '1.5', 'NaN', 'Infinity', '2;echo injected'].map(jobs => ['--target=aarch64-linux', `--jobs=${jobs}`]),
  ]) assert.throws(() => parseOptions(args), undefined, `Must reject ${JSON.stringify(args)}`);
});

test('shell quoting preserves spaces, apostrophes, dollar signs and command syntax', { skip: process.platform === 'win32' }, () => {
  for (const value of ['', "path with spaces and an apostrophe'", '$HOME $(printf expanded) `printf expanded`', 'line one\nline two']) {
    const actual = execFileSync('/bin/sh', ['-c', `printf '%s' ${shellQuote(value)}`], { encoding: 'utf8' });
    assert.equal(actual, value);
  }
});
