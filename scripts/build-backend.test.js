import assert from 'node:assert/strict';
import test from 'node:test';
import { libsaisBackend, linuxMuslTarget } from './build-backend.js';
import { resolveBuildTarget } from './build-target.js';

test('implicit and explicit musl targets identify the same runtime directory', () => {
  for (const arch of ['aarch64', 'x86_64']) {
    for (const target of [`${arch}-linux`, `${arch}-linux-musl`]) {
      assert.deepEqual(linuxMuslTarget(target), { arch, directoryName: `${arch}-linux` });
    }
  }
});

test('only Linux ARM musl selects OpenMP, preserving the actual requested target', () => {
  for (const target of ['aarch64-linux', 'aarch64-linux-musl']) {
    assert.deepEqual(libsaisBackend(target), {
      name: 'openmp', runtimeTarget: target, runtimeDirectory: 'vendors/openmp/aarch64-linux',
    });
  }
  for (const target of ['x86_64-linux', 'x86_64-linux-musl']) {
    assert.deepEqual(libsaisBackend(target), { name: 'serial' });
  }
});

test('versioned Linux targets retain their kernel constraints in runtime compilation', () => {
  for (const target of [
    'aarch64-linux.5.4',
    'aarch64-linux.5.4-musl',
    'aarch64-linux.5.4.0...6.8.0',
    'aarch64-linux.5.4.0...6.8.0-musl',
  ]) {
    assert.deepEqual(linuxMuslTarget(target), { arch: 'aarch64', directoryName: 'aarch64-linux' });
    assert.deepEqual(libsaisBackend(target), {
      name: 'openmp', runtimeTarget: target, runtimeDirectory: 'vendors/openmp/aarch64-linux',
    });
  }
  assert.deepEqual(linuxMuslTarget('x86_64-linux.5.4.0...6.8.0-musl'), { arch: 'x86_64', directoryName: 'x86_64-linux' });
  assert.deepEqual(libsaisBackend('x86_64-linux.5.4.0...6.8.0-musl'), { name: 'serial' });
});

test('kernel versions require both major and minor components, matching Zig', () => {
  for (const target of [
    'aarch64-linux.5', 'aarch64-linux.5-musl',
    'aarch64-linux.5...6.8-musl', 'aarch64-linux.5.4...6-musl',
    'aarch64-linux.5...6', 'x86_64-linux.5.4...6',
  ]) {
    assert.equal(linuxMuslTarget(target), null, target);
    assert.deepEqual(libsaisBackend(target), { name: 'serial' }, target);
  }
});

test('GNU targets and other platforms cannot reuse the musl OpenMP runtime', () => {
  for (const target of [
    'aarch64-linux-gnu', 'aarch64-linux-gnu.2.17', 'aarch64-linux.5.4-gnu',
    'x86_64-linux-gnu', 'x86_64-linux-gnu.2.28',
    'aarch64-macos', 'aarch64-macos.14.0', 'x86_64-macos.14.0',
    'aarch64-windows-msvc', 'x86_64-windows', 'x86_64-windows-gnu',
    'aarch64-linux-android', 'riscv64-linux-musl', 'aarch64-linux;echo injected',
  ]) {
    assert.equal(linuxMuslTarget(target), null, target);
    assert.deepEqual(libsaisBackend(target), { name: 'serial' }, target);
  }
});

test('cross-build backend follows the artifact target rather than the compiler host', () => {
  for (const host of [
    { platform: 'darwin', arch: 'arm64' },
    { platform: 'linux', arch: 'x64' },
  ]) {
    const target = resolveBuildTarget({ ...host, args: ['--target=aarch64-linux'], env: {} });
    assert.equal(libsaisBackend(target).name, 'openmp');
    const gnuTarget = resolveBuildTarget({ ...host, args: [], env: { ZIG_TARGET: 'aarch64-linux-gnu' } });
    assert.deepEqual(libsaisBackend(gnuTarget), { name: 'serial' });
  }
  const nativeLinuxDefault = resolveBuildTarget({ platform: 'linux', arch: 'arm64', args: [], env: {} });
  assert.equal(nativeLinuxDefault, 'aarch64-linux-gnu');
  assert.deepEqual(libsaisBackend(nativeLinuxDefault), { name: 'serial' });
});
