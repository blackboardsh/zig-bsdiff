#!/usr/bin/env node
// Pinned static runtime for Linux ARM releases and explicit diagnostics.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureOpenmpSource, fileSha256, OPENMP_SOURCE, sha256 } from './openmp-source.js';
import { linuxMuslTarget } from './build-backend.js';

const scriptPath = fileURLToPath(import.meta.url);
export const OPENMP_OPTIONS = [
  '-DCMAKE_BUILD_TYPE=Release',
  '-DLIBOMP_ENABLE_SHARED=OFF',
  '-DOPENMP_ENABLE_LIBOMPTARGET=OFF',
  '-DOPENMP_ENABLE_OMPT_TOOLS=OFF',
  '-DOPENMP_ENABLE_LIBOMP_PROFILING=OFF',
  '-DLIBOMP_OMPT_SUPPORT=OFF',
  '-DLIBOMP_OMPD_SUPPORT=OFF',
  '-DLIBOMP_OMPD_GDB_SUPPORT=OFF',
  '-DLIBOMP_USE_HWLOC=OFF',
  '-DLIBOMP_USE_ITT_NOTIFY=OFF',
  '-DLIBOMP_USE_STDCPPLIB=OFF',
  '-DLIBOMP_USE_VERSION_SYMBOLS=OFF',
  '-DLIBOMP_USE_ADAPTIVE_LOCKS=OFF',
  '-DLIBOMP_ENABLE_ASSERTIONS=OFF',
  '-DLIBOMP_COPY_EXPORTS=OFF',
];
export function parseOptions(args) {
  const options = {};
  for (const arg of args) {
    const match = /^--(target|archive|jobs|zig)=(.+)$/.exec(arg);
    if (!match || options[match[1]]) throw new Error(`Invalid or duplicate option: ${arg}`);
    options[match[1]] = match[2];
  }
  if (!linuxMuslTarget(options.target)) throw new Error('Specify a Linux musl target such as --target=aarch64-linux');
  const jobs = Number(options.jobs ?? 4);
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 64) throw new Error('--jobs must be an integer from 1 to 64');
  return { ...options, jobs };
}
export const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`;

export function buildOpenmp(options, root = process.cwd()) {
  assert.ok(['darwin', 'linux'].includes(process.platform), 'Building static OpenMP currently requires a Unix host');
  const linuxTarget = linuxMuslTarget(options.target);
  assert.ok(linuxTarget, 'OpenMP runtime must use an explicit Linux musl target');
  const zig = resolve(options.zig ?? join(root, 'vendors', 'zig', 'zig'));
  const zigVersion = execFileSync(zig, ['version'], { encoding: 'utf8' }).trim();
  assert.equal(zigVersion, '0.17.0', 'Use the same pinned Zig compiler as the release build');
  const cmakeVersion = execFileSync('cmake', ['--version'], { encoding: 'utf8' }).split('\n')[0];
  const ninjaVersion = execFileSync('ninja', ['--version'], { encoding: 'utf8' }).trim();
  const base = join(root, 'vendors', 'openmp');
  const source = join(base, 'source');
  ensureOpenmpSource(source, { archivePath: options.archive ? resolve(options.archive) : undefined });
  // Canonical paths keep setup and build.zig aligned for target aliases. The
  // exact requested target remains in compiler flags and the cache identity.
  const output = join(base, linuxTarget.directoryName);
  const build = join(base, `build-${linuxTarget.directoryName}`);
  const tools = join(base, `tools-${linuxTarget.directoryName}`);
  const cflags = ['-target', options.target, '-mcpu=baseline', '-O3'];
  const identity = {
    schema: 1, source: OPENMP_SOURCE, target: options.target, zigVersion,
    compilerSha256: fileSha256(zig), cmakeVersion, ninjaVersion, cflags,
    options: OPENMP_OPTIONS, setupSha256: fileSha256(scriptPath),
    backendHelperSha256: fileSha256(fileURLToPath(new URL('./build-backend.js', import.meta.url))),
  };
  const key = sha256(JSON.stringify(identity));
  const receiptPath = join(output, 'receipt.json');
  const artifacts = ['lib/libomp.a', 'include/omp.h', 'LICENSE.TXT'];
  if (existsSync(receiptPath)) {
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    if (receipt.key === key && artifacts.every(name => existsSync(join(output, name)) && fileSha256(join(output, name)) === receipt.files?.[name])) {
      console.log(`Verified cached static OpenMP runtime: ${output}`);
      return output;
    }
  }
  rmSync(receiptPath, { force: true });
  rmSync(build, { recursive: true, force: true });
  mkdirSync(build, { recursive: true });
  mkdirSync(tools, { recursive: true });
  // Fixed argv wrappers also reach CMake's nested compiler probes, which do not
  // forward all parent toolchain flags. Shell quoting handles checkout spaces.
  for (const [name, command] of [['cc', 'cc'], ['cxx', 'c++'], ['ar', 'ar'], ['ranlib', 'ranlib']]) {
    const args = [zig, command, ...(['cc', 'c++'].includes(command) ? cflags : [])];
    writeFileSync(join(tools, name), `#!/bin/sh\nexec ${args.map(shellQuote).join(' ')} "$@"\n`, { mode: 0o755 });
  }
  // Do not let a developer's host CPU or linker flags leak into this runtime.
  const env = { ...process.env };
  for (const name of ['CC', 'CXX', 'CFLAGS', 'CXXFLAGS', 'CPPFLAGS', 'ASMFLAGS', 'LDFLAGS']) delete env[name];
  // CMake invokes Python helpers from the verified source tree. Bytecode caches
  // would modify that tree and force a checksum-verified re-download next time.
  env.PYTHONDONTWRITEBYTECODE = '1';
  const run = (command, args) => execFileSync(command, args, { stdio: 'inherit', env });
  run('cmake', ['-S', join(source, 'openmp'), '-B', build, '-G', 'Ninja',
    ...OPENMP_OPTIONS, '-DCMAKE_SYSTEM_NAME=Linux', `-DCMAKE_SYSTEM_PROCESSOR=${options.target.split('-')[0]}`,
    `-DCMAKE_C_COMPILER=${join(tools, 'cc')}`, `-DCMAKE_CXX_COMPILER=${join(tools, 'cxx')}`,
    `-DCMAKE_ASM_COMPILER=${join(tools, 'cc')}`, `-DCMAKE_AR=${join(tools, 'ar')}`, `-DCMAKE_RANLIB=${join(tools, 'ranlib')}`]);
  run('cmake', ['--build', build, '--target', 'omp', '--parallel', String(options.jobs)]);
  mkdirSync(join(output, 'lib'), { recursive: true });
  mkdirSync(join(output, 'include'), { recursive: true });
  copyFileSync(join(build, 'runtime', 'src', 'libomp.a'), join(output, 'lib', 'libomp.a'));
  copyFileSync(join(build, 'runtime', 'src', 'omp.h'), join(output, 'include', 'omp.h'));
  copyFileSync(join(source, 'openmp', 'LICENSE.TXT'), join(output, 'LICENSE.TXT'));
  writeFileSync(receiptPath, JSON.stringify({ key, identity, files: Object.fromEntries(artifacts.map(name => [name, fileSha256(join(output, name))])) }, null, 2) + '\n');
  console.log(`Built static OpenMP runtime: ${output}`);
  return output;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { buildOpenmp(parseOptions(process.argv.slice(2))); }
  catch (error) { console.error(error); process.exitCode = 1; }
}
