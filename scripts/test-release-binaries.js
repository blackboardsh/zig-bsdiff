import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const directory = resolve(process.argv[2] ?? 'dist');
const arch = process.argv[3] ?? process.arch;
assert.ok(['arm64', 'x64'].includes(arch), 'Supported release architecture');
assert.equal(process.arch, arch, 'Run release validation in a native target process');
const binaries = ['bsdiff', 'bspatch'].map((name) => join(directory, `${name}${process.platform === 'win32' ? '.exe' : ''}`));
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
  const before = Buffer.from('Native binary patch roundtrip\n'.repeat(4096));
  const after = Buffer.concat([before.subarray(0, 10000), Buffer.from('modified content'), before.subarray(10500)]);
  writeFileSync(original, before);
  writeFileSync(updated, after);
  execFileSync(binaries[0], [original, updated, patch, '--use-zstd'], { stdio: 'inherit' });
  execFileSync(binaries[1], [original, restored, patch], { stdio: 'inherit' });
  assert.deepEqual(readFileSync(restored), after);
  console.log(`Validated ${arch} release binaries and binary patch roundtrip`);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
