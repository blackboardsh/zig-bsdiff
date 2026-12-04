import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';

const directory = resolve(process.argv[2] ?? 'dist');
const arch = process.argv[3] ?? process.arch;
assert.ok(['arm64', 'x64'].includes(arch), 'Supported release architecture');
assert.equal(process.arch, arch, 'Run release validation in a native target process');
const binaries = ['bsdiff', 'bspatch'].map((name) => join(directory, `${name}${process.platform === 'win32' ? '.exe' : ''}`));
assert.ok(readFileSync(join(directory, 'LICENSE.libsais')).length > 0);
const parallelSuffix = process.platform === 'linux' && arch === 'arm64';
if (parallelSuffix) assert.ok(readFileSync(join(directory, 'LICENSE.openmp')).length > 0);
if (process.platform === 'win32') {
  for (const binary of binaries) {
    const bytes = readFileSync(binary);
    const pe = bytes.readUInt32LE(0x3c);
    assert.equal(bytes.readUInt32LE(pe), 0x4550, 'PE signature');
    assert.equal(bytes.readUInt16LE(pe + 4), { arm64: 0xaa64, x64: 0x8664 }[arch], `${binary} PE architecture`);
  }
}
if (process.platform === 'linux') {
  assert.equal(execFileSync('uname', ['-m'], { encoding: 'utf8' }).trim(), { arm64: 'aarch64', x64: 'x86_64' }[arch]);
  for (const binary of binaries) {
    const bytes = readFileSync(binary);
    assert.equal(bytes.subarray(0, 4).toString('hex'), '7f454c46', 'ELF signature');
    assert.equal(bytes[4], 2, 'ELF64');
    assert.equal(bytes[5], 1, 'Little-endian ELF');
    assert.equal(bytes.readUInt16LE(18), { arm64: 183, x64: 62 }[arch], `${binary} ELF architecture`);
    const options = { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } };
    const programHeaders = execFileSync('readelf', ['--program-headers', '--wide', binary], options);
    const dynamic = execFileSync('readelf', ['--dynamic', '--wide', binary], options);
    assert.ok(!/^\s*INTERP\s/m.test(programHeaders), `${binary} must remain a static Linux executable`);
    assert.ok(!/\(NEEDED\)/.test(dynamic), `${binary} must not require additional shared libraries`);
  }
}
const temporary = mkdtempSync(join(tmpdir(), 'zig-bsdiff-release-'));
try {
  const original = join(temporary, 'original.bin');
  const updated = join(temporary, 'updated.bin');
  const patch = join(temporary, 'patch.bin');
  const restored = join(temporary, 'restored.bin');
  // Cross the production suffix threshold and exercise a size-changing patch.
  const before = Buffer.alloc(2 * 1024 * 1024 + 4096);
  let seed = 0x12345678;
  for (let index = 0; index < before.length; index++) {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    before[index] = seed & 255;
  }
  const after = Buffer.concat([before.subarray(0, 10000), Buffer.from('modified content'), before.subarray(10500), Buffer.from('new tail')]);
  assert.ok(after.length >= 2 * 1024 * 1024, 'Keep both sides large enough for two diff chunks');
  const cleanEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OMP_|KMP_)/.test(key)));
  const cases = parallelSuffix
    ? [
      { environment: {} },
      { environment: { OMP_THREAD_LIMIT: '1' } },
      { environment: { OMP_PROC_BIND: 'close', OMP_PLACES: 'cores' } },
      { environment: { OMP_PROC_BIND: 'close', OMP_PLACES: 'cores' }, small: true },
    ]
    : [{ environment: {} }];
  for (const { environment, small = false } of cases) {
    const expected = small ? after.subarray(0, 128 * 1024) : after;
    writeFileSync(original, small ? before.subarray(0, 128 * 1024) : before);
    writeFileSync(updated, expected);
    const result = spawnSync(binaries[0], [original, updated, patch, '--use-zstd'], {
      encoding: 'utf8', env: { ...cleanEnvironment, ...environment }, timeout: 120000,
    });
    process.stdout.write(result.stdout ?? '');
    process.stderr.write(result.stderr ?? '');
    assert.equal(result.status, 0, `Patch generation failed: ${JSON.stringify(environment)} ${result.error ?? ''}`);
    if (parallelSuffix && availableParallelism() > 1) {
      assert.match(result.stderr, small
        ? /Suffix array backend: serial, requested threads: 1\b/
        : /Suffix array backend: OpenMP, requested threads: (?:[2-9]|1[0-6])\b/);
      assert.match(result.stderr, new RegExp(`Parallel diff with ${small ? 1 : 2} chunks on ${availableParallelism()} CPUs`));
    }
    execFileSync(binaries[1], [original, restored, patch], { stdio: 'inherit', timeout: 120000 });
    assert.deepEqual(readFileSync(restored), expected);
    console.log(`Packaged roundtrip passed with ${JSON.stringify(environment)}, small=${small}`);
  }
  console.log(`Validated ${arch} release binaries and binary patch roundtrip`);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
