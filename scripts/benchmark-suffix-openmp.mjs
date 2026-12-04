import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { LIBSAIS_SOURCE, validateLibsaisSource } from './libsais-source.js';
import { OPENMP_SOURCE } from './openmp-source.js';
import { OPENMP_OPTIONS } from './setup-openmp.js';

const options = Object.fromEntries(process.argv.slice(2).map(argument => {
  const index = argument.indexOf('=');
  assert.ok(argument.startsWith('--') && index > 2, `Expected --name=value: ${argument}`);
  return [argument.slice(2, index), argument.slice(index + 1)];
}));
const binary = resolve(options.binary ?? 'benchmark-build/benchmark-suffix-openmp');
const target = options.target ?? 'aarch64-linux';
const fixtures = resolve(options.fixtures ?? 'benchmark-fixtures');
const output = resolve(options.output ?? 'benchmark-results/openmp');
const runtime = resolve(options.runtime ?? `vendors/openmp/${target}`);
mkdirSync(output, { recursive: true });
const report = { diagnostic: 'libsais-2.12.3-openmp-suffix-only', runs: [] };
const environment = {
  OMP_DYNAMIC: 'FALSE', OMP_PROC_BIND: 'close', OMP_PLACES: 'cores',
  OMP_WAIT_POLICY: 'PASSIVE', OMP_NUM_THREADS: '16', OMP_THREAD_LIMIT: '16',
  LC_ALL: 'C',
};
function save() { writeFileSync(join(output, 'results.json'), JSON.stringify(report, null, 2) + '\n'); }
function file(path) { return existsSync(path) ? readFileSync(path, 'utf8') : null; }
function command(executable, args, optional = false) {
  const result = spawnSync(executable, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 30000, env: { ...process.env, LC_ALL: 'C' } });
  if (!optional) assert.equal(result.status, 0, `${executable}: ${result.stderr || result.error || ''}`);
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}
async function sha256(path) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
}
function memory() {
  return { meminfo: file('/proc/meminfo'), current: file('/sys/fs/cgroup/memory.current'), peak: file('/sys/fs/cgroup/memory.peak'), events: file('/sys/fs/cgroup/memory.events') };
}
function elf(path) {
  const bytes = Buffer.alloc(64);
  const fd = openSync(path, 'r');
  try { assert.equal(readSync(fd, bytes, 0, bytes.length, 0), bytes.length); } finally { closeSync(fd); }
  assert.equal(bytes.subarray(0, 4).toString('hex'), '7f454c46');
  assert.equal(bytes[4], 2, 'ELF64');
  assert.equal(bytes[5], 1, 'Little-endian ELF');
  assert.equal(bytes.readUInt16LE(18), 183, 'Native AArch64 ELF');
  const headers = command('readelf', ['--file-header', '--program-headers', '--wide', path]).stdout;
  const dynamic = command('readelf', ['--dynamic', '--wide', path]).stdout;
  assert.ok(!/^\s*INTERP\s/m.test(headers), 'Diagnostic must have no ELF interpreter');
  assert.ok(!/\(NEEDED\)/.test(dynamic), 'Diagnostic must have no shared-library dependencies');
  assert.ok(!/\((RPATH|RUNPATH)\)/.test(dynamic), 'Diagnostic must have no runtime search path');
  return { headers, dynamic, description: command('file', [path]).stdout.trim() };
}
function affinity() {
  const allowed = readFileSync('/proc/self/status', 'utf8').match(/^Cpus_allowed_list:\s*(.+)$/m)?.[1];
  assert.ok(allowed, 'Kernel affinity must be available');
  const cpus = allowed.split(',').flatMap(range => {
    const [first, last = first] = range.split('-').map(Number);
    return Array.from({ length: last - first + 1 }, (_, index) => first + index);
  });
  assert.ok(cpus.length >= 16, 'Use a Namespace ARM profile with at least 16 available logical CPUs');
  return { allowed, selected: cpus.slice(0, 16).join(',') };
}
async function buildDiagnostic(runtimeArchive) {
  assert.equal(target, 'aarch64-linux', 'Initial diagnostic builds only native Linux ARM');
  const compiler = resolve('vendors/zig/zig');
  assert.equal(command(compiler, ['version']).stdout.trim(), '0.17.0');
  const directory = dirname(binary);
  mkdirSync(directory, { recursive: true });
  const driver = resolve('scripts/benchmark-suffix-openmp.c');
  const sources = [resolve('vendors/libsais/libsais.c'), resolve('vendors/libsais/libsais64.c'), driver];
  const objects = sources.map((_, index) => join(directory, `openmp-${index}.o`));
  const flags = ['-target', target, '-mcpu=baseline', '-O3', '-std=c99', '-DLIBSAIS_OPENMP', '-fopenmp', '-I', resolve('vendors/libsais'), '-I', join(runtime, 'include')];
  const commands = sources.map((source, index) => ['cc', ...flags, '-c', source, '-o', objects[index]]);
  // Explicit archive linking avoids an implicit shared -lomp dependency.
  commands.push(['cc', '-target', target, '-mcpu=baseline', '-O3', ...objects, runtimeArchive, '-lc', '-lpthread', '-lm', '-ldl', '-o', binary]);
  report.build = {
    target, compiler: { version: '0.17.0', ...elf(compiler), sha256: await sha256(compiler) },
    driverSha256: await sha256(driver), commands: commands.map(args => [compiler, ...args]),
    completed: [],
  };
  save();
  for (const [index, args] of commands.entries()) {
    const start = performance.now();
    const result = spawnSync(compiler, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 300000, killSignal: 'SIGKILL' });
    writeFileSync(join(output, `build-${index + 1}.log`), `${result.stdout ?? ''}${result.stderr ?? ''}`);
    report.build.completed.push({ order: index + 1, status: result.status, signal: result.signal, error: result.error?.message, seconds: (performance.now() - start) / 1000 });
    save();
    assert.equal(result.status, 0, `Diagnostic build command ${index + 1} failed; see saved log`);
  }
  report.build.objects = [];
  for (const object of objects) {
    const headers = command('readelf', ['--file-header', '--wide', object]).stdout;
    assert.match(headers, /Machine:\s+AArch64/);
    report.build.objects.push({ file: object, sha256: await sha256(object), headers });
  }
  report.binary = { ...elf(binary), sha256: await sha256(binary) };
  writeFileSync(join(output, 'build-receipt.json'), JSON.stringify({ ...report.build, binary: report.binary, libsais: report.libsais, openmp: report.openmp }, null, 2) + '\n');
  save();
}
function validateRun(run, expectedBytes) {
  assert.equal(run.status, 0, `${run.mode} diagnostic failed; see retained logs`);
  const events = run.events;
  const start = events.filter(event => event.type === 'start');
  assert.equal(start.length, 1);
  assert.equal(start[0].libsaisVersion, '2.12.3');
  assert.equal(start[0].inputBytes, expectedBytes);
  assert.equal(start[0].inputReadOnly, true);
  assert.equal(start[0].prefaulted, true);
  assert.equal(start[0].runtimeDynamic, 0);
  assert.equal(start[0].runtimeThreadLimit, run.mode === 'limited' ? 1 : 16);
  const expected = run.mode === 'limited' ? [0, 4, 4] : [0, 1, 2, 4, 8, 16, 16, 8, 4, 2, 1, 0];
  const samples = events.filter(event => event.type === 'sample');
  assert.equal(samples.length, expected.length);
  samples.forEach((sample, index) => {
    assert.equal(sample.order, index + 1);
    assert.equal(sample.api, expected[index] === 0 ? 'libsais64' : 'libsais64_omp');
    assert.equal(sample.requestedThreads, Math.max(1, expected[index]));
    assert.equal(sample.teamProbeThreads, run.mode === 'limited' ? 1 : Math.max(1, expected[index]));
    assert.equal(sample.result, 0);
    assert.equal(sample.comparison, index === 0 ? 'reference-created' : 'memcmp-equal');
    for (const key of ['wallSeconds', 'processCpuSeconds', 'maxRssKiB']) assert.ok(Number.isFinite(sample[key]) && sample[key] > 0, `Invalid ${key}`);
  });
  assert.deepEqual(events.at(-1), { type: 'complete', samples: expected.length, exactComparisons: expected.length - 1, entriesComparedEach: expectedBytes });
  return samples;
}
function measured(mode, input, cpuList) {
  const stdoutPath = join(output, `${mode}.jsonl`);
  const stderrPath = join(output, `${mode}.stderr.log`);
  const timePath = join(output, `${mode}.time.txt`);
  const stdout = openSync(stdoutPath, 'w');
  const stderr = openSync(stderrPath, 'w');
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OMP_|KMP_|GOMP_)/.test(key)));
  const env = { ...inherited, ...environment, ...(mode === 'limited' ? { OMP_THREAD_LIMIT: '1' } : {}) };
  const run = { mode, environment: Object.fromEntries(Object.keys(environment).map(key => [key, env[key]])), memoryBefore: memory() };
  report.runs.push(run);
  save();
  const start = performance.now();
  let result;
  try {
    // Direct files retain completed samples even if the process is cancelled.
    result = spawnSync('timeout', ['--signal=TERM', '--kill-after=10s', mode === 'limited' ? '2m' : '40m', '/usr/bin/time', '--format=%e %U %S %M %x', '--output', timePath, 'taskset', '--cpu-list', cpuList, binary, input, mode], { env, stdio: ['ignore', stdout, stderr] });
  } finally { closeSync(stdout); closeSync(stderr); }
  run.status = result.status;
  run.signal = result.signal;
  run.error = result.error?.message;
  run.wallSeconds = (performance.now() - start) / 1000;
  run.memoryAfter = memory();
  run.gnuTime = file(timePath);
  run.events = readFileSync(stdoutPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  save();
  return run;
}

try {
  assert.equal(process.platform, 'linux');
  assert.equal(process.arch, 'arm64', 'Initial diagnostic targets native Namespace Linux ARM');
  assert.equal(command('uname', ['-m']).stdout.trim(), 'aarch64');
  report.affinity = affinity();
  const cpuMax = file('/sys/fs/cgroup/cpu.max');
  if (cpuMax && !cpuMax.startsWith('max ')) {
    const [quota, period] = cpuMax.trim().split(/\s+/).map(Number);
    assert.ok(quota / period >= 16, 'At least 16 CPUs of cgroup quota required');
  }
  const memoryMax = file('/sys/fs/cgroup/memory.max');
  const totalBytes = Number(readFileSync('/proc/meminfo', 'utf8').match(/^MemTotal:\s+(\d+) kB$/m)?.[1]) * 1024;
  const memoryLimit = memoryMax?.trim() === 'max' || memoryMax === null ? totalBytes : Math.min(totalBytes, Number(memoryMax));
  assert.ok(memoryLimit >= 24 * 1024 ** 3, 'This two-array diagnostic requires at least 24 GiB; use Namespace 32GB, not GitHub 16GB');
  report.host = {
    uname: command('uname', ['-a']).stdout.trim(), lscpu: command('lscpu', ['--json']).stdout,
    cpuinfo: file('/proc/cpuinfo'), cpuMax, memoryMax, totalBytes, memoryLimit,
    node: process.version, architecture: process.arch, environment,
    runner: { name: process.env.RUNNER_NAME, runId: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT, label: process.env.BENCHMARK_RUNNER_LABEL },
    commit: command('git', ['rev-parse', 'HEAD']).stdout.trim(), memoryBefore: memory(),
  };
  save();
  validateLibsaisSource('vendors/libsais');
  assert.equal(LIBSAIS_SOURCE.version, '2.12.3');
  report.libsais = { expected: LIBSAIS_SOURCE, actualFiles: {} };
  for (const name of Object.keys(LIBSAIS_SOURCE.files)) report.libsais.actualFiles[name] = await sha256(join('vendors/libsais', name));
  const runtimeArchive = join(runtime, 'lib', 'libomp.a');
  const runtimeHeaders = command('readelf', ['--file-header', '--wide', runtimeArchive]).stdout;
  const machines = [...runtimeHeaders.matchAll(/^\s*Machine:\s*(.+)$/gm)].map(match => match[1].trim());
  assert.ok(machines.length > 0, 'Runtime archive must contain native ELF objects');
  for (const machine of machines) assert.equal(machine, 'AArch64');
  const runtimeReceipt = JSON.parse(readFileSync(join(runtime, 'receipt.json'), 'utf8'));
  assert.equal(runtimeReceipt.key, createHash('sha256').update(JSON.stringify(runtimeReceipt.identity)).digest('hex'), 'Runtime receipt identity');
  assert.equal(runtimeReceipt.identity.target, target);
  assert.deepEqual(runtimeReceipt.identity.source, OPENMP_SOURCE);
  assert.deepEqual(runtimeReceipt.identity.options, OPENMP_OPTIONS);
  assert.equal(runtimeReceipt.identity.setupSha256, await sha256(resolve('scripts/setup-openmp.js')));
  assert.equal(runtimeReceipt.identity.zigVersion, '0.17.0');
  assert.equal(runtimeReceipt.identity.compilerSha256, await sha256(resolve('vendors/zig/zig')));
  assert.deepEqual(runtimeReceipt.identity.cflags, ['-target', target, '-mcpu=baseline', '-O3']);
  for (const name of ['lib/libomp.a', 'include/omp.h', 'LICENSE.TXT']) {
    assert.equal(await sha256(join(runtime, name)), runtimeReceipt.files[name], `Runtime artifact receipt: ${name}`);
  }
  report.openmp = { receipt: runtimeReceipt, archiveSha256: runtimeReceipt.files['lib/libomp.a'], headerSha256: runtimeReceipt.files['include/omp.h'], objectCount: machines.length, archiveHeaders: runtimeHeaders };
  copyFileSync(join(runtime, 'receipt.json'), join(output, 'openmp-runtime-receipt.json'));
  await buildDiagnostic(runtimeArchive);
  const manifest = JSON.parse(readFileSync(join(fixtures, 'manifest.json'), 'utf8'));
  assert.equal(manifest.old.bytes, 858900480);
  assert.equal(manifest.old.sha256, 'd706c9eb542fdcf518ead13d1ac0646bfa1546fd958a32abb792f3d7ed2d45f4');
  const input = join(fixtures, manifest.old.file);
  assert.equal(statSync(input).size, manifest.old.bytes);
  assert.equal(await sha256(input), manifest.old.sha256);
  report.fixture = manifest;
  save();

  // A separate process is required: the runtime reads thread-limit settings
  // at initialization. Mix degenerate and random regions to exercise sorting.
  const small = Buffer.alloc(1024 * 1024);
  let state = 0x1286abcd;
  for (let index = 0; index < small.length; index++) {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    const region = Math.floor(index / 65536) % 3;
    small[index] = region === 0 ? 0 : region === 1 ? index & 255 : state & 255;
  }
  const smallPath = join(fixtures, 'openmp-limited.bin');
  writeFileSync(smallPath, small);
  report.limitedFixture = { bytes: small.length, sha256: createHash('sha256').update(small).digest('hex'), algorithm: 'mixed-64KiB-zero-ramp-xorshift32-v1-seed-1286abcd' };
  save();
  console.log('Checking requested four-thread sort when runtime can provide only one thread.');
  validateRun(measured('limited', smallPath, report.affinity.selected), small.length);
  console.log('Comparing serial and OpenMP suffix arrays at 1/2/4/8/16 threads; full memcmp after every sample.');
  const samples = validateRun(measured('full', input, report.affinity.selected), manifest.old.bytes);
  assert.equal(await sha256(input), manifest.old.sha256);
  report.inputFileUnchanged = true;
  report.complete = true;
  report.host.memoryAfter = memory();
  save();
  const lines = ['| API | Threads | Sample 1 | Sample 2 | Mean | Process CPU / wall |', '|---|---:|---:|---:|---:|---:|'];
  for (const threads of [0, 1, 2, 4, 8, 16]) {
    const pair = samples.filter(sample => sample.api === (threads === 0 ? 'libsais64' : 'libsais64_omp') && sample.requestedThreads === Math.max(1, threads));
    assert.equal(pair.length, 2);
    const wall = pair.reduce((sum, sample) => sum + sample.wallSeconds, 0);
    const cpu = pair.reduce((sum, sample) => sum + sample.processCpuSeconds, 0);
    lines.push(`| ${threads === 0 ? 'serial' : 'OpenMP'} | ${Math.max(1, threads)} | ${pair[0].wallSeconds.toFixed(2)}s | ${pair[1].wallSeconds.toFixed(2)}s | ${(wall / 2).toFixed(2)}s | ${(cpu / wall).toFixed(2)} |`);
  }
  const summary = `Pinned libsais 2.12.3, native static ARM executable, identical 858900480-byte Kitchen beta17 input. Input and both output arrays were prefaulted; timing covers only the suffix API. Every later result matched all serial reference entries. The requested-four/runtime-one-thread check passed. Runtime team probes show available teams; process CPU time reports aggregate utilization.\n\n${lines.join('\n')}\n`;
  writeFileSync(join(output, 'summary.md'), summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  console.log(summary);
} catch (error) {
  report.failure = { message: error.message, stack: error.stack, memory: memory() };
  save();
  throw error;
}
