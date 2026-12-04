import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { LIBSAIS_SOURCE, validateLibsaisSource } from './libsais-source.js';

const options = Object.fromEntries(process.argv.slice(2).map(arg => {
  const split = arg.indexOf('=');
  assert.ok(arg.startsWith('--') && split > 2, `Expected --name=value, got ${arg}`);
  return [arg.slice(2, split), arg.slice(split + 1)];
}));
const baseline = resolve(options.baseline ?? '../baseline');
const candidate = resolve(options.candidate ?? '.');
const fixtures = resolve(options.fixtures ?? 'benchmark-fixtures');
const output = resolve(options.output ?? 'benchmark-results');
mkdirSync(output, { recursive: true });
const results = [];
const reports = {};
const sequence = ['baseline', 'candidate', 'candidate', 'baseline', 'baseline', 'candidate'];
const sourceDirectories = { baseline, candidate };
const manifest = JSON.parse(readFileSync(join(fixtures, 'manifest.json'), 'utf8'));
copyFileSync(join(fixtures, 'manifest.json'), join(output, 'fixture.json'));
const oldFile = join(fixtures, manifest.old.file);
const newFile = join(fixtures, manifest.new.file);

function command(executable, args, cwd = process.cwd(), optional = false) {
  const result = spawnSync(executable, args, { cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 30000 });
  if (!optional) assert.equal(result.status, 0, `${executable} ${args.join(' ')}: ${result.stderr || result.error || ''}`);
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}
function text(executable, args, cwd) { return command(executable, args, cwd).stdout.trim(); }
function optionalFile(path) { return existsSync(path) ? readFileSync(path, 'utf8') : null; }
async function digest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
function elf(path, standalone = true) {
  const header = Buffer.alloc(64);
  const fd = openSync(path, 'r');
  try { assert.equal(readSync(fd, header, 0, header.length, 0), 64); } finally { closeSync(fd); }
  assert.equal(header.subarray(0, 4).toString('hex'), '7f454c46', `${path}: ELF signature`);
  assert.equal(header[4], 2, `${path}: ELF64`);
  assert.equal(header[5], 1, `${path}: little endian`);
  const expected = process.arch === 'arm64' ? 183 : 62;
  assert.equal(header.readUInt16LE(18), expected, `${path}: native ELF machine`);
  const dynamic = text('readelf', ['--dynamic', '--wide', path]);
  const headers = text('readelf', ['--file-header', '--program-headers', '--wide', path]);
  const needed = [...dynamic.matchAll(/\(NEEDED\).*\[([^\]]+)\]/g)].map(match => match[1]);
  if (standalone) {
    assert.deepEqual(needed, [], `${path}: release CLI must have no shared-library dependencies`);
    assert.ok(!/^\s*INTERP\s/m.test(headers), `${path}: release CLI must have no ELF interpreter`);
  } else {
    const systemLibraries = new Set(['libc.so.6', 'libm.so.6', 'libpthread.so.0', 'libdl.so.2', 'librt.so.1']);
    for (const name of needed) assert.ok(systemLibraries.has(name), `${path}: unexpected toolchain runtime dependency ${name}`);
  }
  assert.ok(!/\((RPATH|RUNPATH)\)/.test(dynamic), `${path}: unexpected runtime search path`);
  return { machine: header.readUInt16LE(18), standalone, file: text('file', [path]), needed, headers, dynamic };
}
function memory() {
  return {
    meminfo: optionalFile('/proc/meminfo'),
    current: optionalFile('/sys/fs/cgroup/memory.current'),
    events: optionalFile('/sys/fs/cgroup/memory.events'),
    peak: optionalFile('/sys/fs/cgroup/memory.peak'),
  };
}
function save() {
  writeFileSync(join(output, 'results.json'), JSON.stringify({ fixture: manifest, sequence, reports, results }, null, 2) + '\n');
}
function phases(log) {
  const number = expression => {
    const match = log.match(expression);
    assert.ok(match, `Missing phase log: ${expression}`);
    return Number(match[1]);
  };
  return {
    suffixSeconds: number(/Suffix array built in ([\d.]+)s/),
    diffSeconds: number(/Diff phase: ([\d.]+)s/),
    compressionSeconds: number(/Compression: ([\d.]+)s/),
    diffChunks: number(/Parallel diff with (\d+) chunks/),
    cpuCount: number(/CPUs: (\d+)/),
  };
}
function measured(executable, args, prefix, cpuList) {
  const timePath = join(output, `${prefix}.time.txt`);
  const start = performance.now();
  // GNU timeout kills the whole process group, including time/taskset/CLI.
  const result = spawnSync('timeout', ['--signal=TERM', '--kill-after=10s', '10m', '/usr/bin/time', '--format=%e %U %S %M %x', '--output', timePath, 'taskset', '--cpu-list', cpuList, executable, ...args], {
    encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C' },
  });
  const log = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  writeFileSync(join(output, `${prefix}.log`), log);
  const rawTime = existsSync(timePath) ? readFileSync(timePath, 'utf8').trim() : '';
  const values = rawTime.split('\n').at(-1).trim().split(/\s+/).map(Number);
  const timing = values.length === 5 && values.every(Number.isFinite) ? {
    wallSeconds: values[0], userSeconds: values[1], systemSeconds: values[2], maxRssKiB: values[3], exitStatus: values[4],
  } : { rawTime };
  return { status: result.status, signal: result.signal, error: result.error?.message, wallSeconds: (performance.now() - start) / 1000, timing, log };
}

try {
  assert.equal(process.platform, 'linux', 'Use a native Linux runner');
  assert.ok(['arm64', 'x64'].includes(process.arch));
  assert.equal(text('uname', ['-m']), process.arch === 'arm64' ? 'aarch64' : 'x86_64');
  const status = readFileSync('/proc/self/status', 'utf8');
  const allowed = status.match(/^Cpus_allowed_list:\s*(.+)$/m)?.[1];
  assert.ok(allowed, 'Kernel CPU affinity list');
  const cpus = allowed.split(',').flatMap(range => {
    const [first, last = first] = range.split('-').map(Number);
    return Array.from({ length: last - first + 1 }, (_, index) => first + index);
  });
  assert.ok(cpus.length >= 4, 'Four available CPUs required for controlled comparison');
  const cpuList = cpus.slice(0, 4).join(',');
  reports.host = {
    architecture: process.arch, node: process.version, uname: text('uname', ['-a']),
    lscpu: text('lscpu', ['--json']), cpuinfo: optionalFile('/proc/cpuinfo'),
    allowedCpus: allowed, benchmarkCpus: cpuList,
    cpuMax: optionalFile('/sys/fs/cgroup/cpu.max'), memoryMax: optionalFile('/sys/fs/cgroup/memory.max'),
    memoryBefore: memory(),
    runner: { name: process.env.RUNNER_NAME, os: process.env.RUNNER_OS, arch: process.env.RUNNER_ARCH, image: process.env.ImageOS, imageVersion: process.env.ImageVersion, runId: process.env.GITHUB_RUN_ID, runAttempt: process.env.GITHUB_RUN_ATTEMPT },
  };
  save();

  for (const [label, directory] of Object.entries(sourceDirectories)) {
    const zig = join(directory, 'vendors', 'zig', 'zig');
    const libraryDirectory = join(directory, 'vendors', 'libsais');
    const archive = join(libraryDirectory, 'libsais.a');
    const header = readFileSync(join(libraryDirectory, 'libsais.h'), 'utf8');
    const sourceVersion = header.match(/^#define\s+LIBSAIS_VERSION_STRING\s+"([^"]+)"/m)?.[1];
    assert.equal(sourceVersion, label === 'baseline' ? '2.8.6' : '2.12.3', `${label}: expected libsais source version`);
    const sourceReceipt = {};
    if (label === 'candidate') {
      assert.equal(LIBSAIS_SOURCE.version, '2.12.3');
      validateLibsaisSource(libraryDirectory);
      for (const name of Object.keys(LIBSAIS_SOURCE.files)) sourceReceipt[name] = await digest(join(libraryDirectory, name));
    }
    const archiveHeaders = text('readelf', ['--file-header', '--wide', archive]);
    const machines = [...archiveHeaders.matchAll(/^\s*Machine:\s*(.+)$/gm)].map(match => match[1].trim());
    assert.ok(machines.length >= 3, 'libsais archive should include both sources and wrapper');
    for (const machine of machines) assert.equal(machine, process.arch === 'arm64' ? 'AArch64' : 'Advanced Micro Devices X86-64');
    const binaries = {};
    for (const name of ['bsdiff', 'bspatch']) {
      const path = join(directory, 'zig-out', 'bin', name);
      binaries[name] = { ...elf(path), sha256: await digest(path) };
    }
    assert.equal(text(zig, ['version']), '0.17.0');
    reports[label] = {
      commit: text('git', ['rev-parse', 'HEAD'], directory),
      worktree: text('git', ['status', '--short'], directory),
      submodules: text('git', ['submodule', 'status', '--recursive'], directory),
      zig: { version: text(zig, ['version']), ...elf(zig, false), sha256: await digest(zig) },
      libsais: {
        buildTarget: readFileSync(join(directory, 'vendors', 'libsais', '.build-target'), 'utf8'),
        archiveSha256: await digest(archive), archiveHeaders, machines,
        sourceSha256: await digest(join(directory, 'vendors', 'libsais', 'libsais.c')),
        source64Sha256: await digest(join(directory, 'vendors', 'libsais', 'libsais64.c')),
        version: sourceVersion,
        versionHeader: header.split('\n').filter(line => /LIBSAIS_VERSION/.test(line)),
        ...(label === 'candidate' ? { expectedSource: LIBSAIS_SOURCE, verifiedSourceFiles: sourceReceipt } : {}),
      },
      binaries,
    };
    save();
  }

  // Verify both inputs and warm their page-cache reads outside the timed region.
  for (const [path, expected] of [[oldFile, manifest.old], [newFile, manifest.new]]) {
    assert.equal(statSync(path).size, expected.bytes);
    assert.equal(await digest(path), expected.sha256);
  }
  const counts = { baseline: 0, candidate: 0 };
  for (const label of sequence) {
    counts[label]++;
    const prefix = `${results.length + 1}-${label}-${counts[label]}`;
    const patch = join(fixtures, `${prefix}.patch`);
    const restored = join(fixtures, `${prefix}.restored`);
    const sample = { label, repetition: counts[label], order: results.length + 1, memoryBefore: memory() };
    results.push(sample);
    save();
    console.log(`Starting ${prefix}; identical ${manifest.old.bytes}-byte input; CPUs ${cpuList}`);
    sample.diff = measured(join(sourceDirectories[label], 'zig-out', 'bin', 'bsdiff'), [oldFile, newFile, patch, '--use-zstd'], prefix, cpuList);
    const log = sample.diff.log;
    delete sample.diff.log;
    sample.memoryAfterDiff = memory();
    save();
    assert.equal(sample.diff.status, 0, `${prefix}: bsdiff failed; see saved log`);
    sample.phases = phases(log);
    assert.equal(sample.phases.cpuCount, 4);
    assert.equal(sample.phases.diffChunks, 4);
    sample.patch = { bytes: statSync(patch).size, sha256: await digest(patch) };
    sample.patchApply = measured(join(sourceDirectories[label], 'zig-out', 'bin', 'bspatch'), [oldFile, restored, patch], `${prefix}-apply`, cpuList);
    delete sample.patchApply.log;
    save();
    assert.equal(sample.patchApply.status, 0, `${prefix}: bspatch failed`);
    execFileSync('cmp', ['--silent', newFile, restored]);
    sample.restoredSha256 = await digest(restored);
    assert.equal(sample.restoredSha256, manifest.new.sha256);
    sample.roundtrip = true;
    rmSync(restored);
    if (label === 'candidate' && counts[label] === 1) {
      sample.baselinePatchApply = measured(join(baseline, 'zig-out', 'bin', 'bspatch'), [oldFile, restored, patch], `${prefix}-baseline-apply`, cpuList);
      delete sample.baselinePatchApply.log;
      save();
      assert.equal(sample.baselinePatchApply.status, 0, 'Baseline bspatch must apply candidate patch');
      execFileSync('cmp', ['--silent', newFile, restored]);
      sample.baselineRoundtrip = true;
      rmSync(restored);
    }
    rmSync(patch);
    sample.memoryAfter = memory();
    save();
    console.log(JSON.stringify({ label, repetition: counts[label], ...sample.phases, ...sample.diff.timing, patchBytes: sample.patch.bytes, roundtrip: true }));
  }
  reports.complete = true;
  reports.memoryAfter = memory();
  save();
  const median = numbers => [...numbers].sort((a, b) => a - b)[Math.floor(numbers.length / 2)];
  const lines = ['| Variant | Suffix median | Diff median | Compression median | CLI median | Max RSS |', '|---|---:|---:|---:|---:|---:|'];
  for (const label of ['baseline', 'candidate']) {
    const samples = results.filter(result => result.label === label);
    lines.push(`| ${label} | ${median(samples.map(result => result.phases.suffixSeconds)).toFixed(2)}s | ${median(samples.map(result => result.phases.diffSeconds)).toFixed(2)}s | ${median(samples.map(result => result.phases.compressionSeconds)).toFixed(2)}s | ${median(samples.map(result => result.diff.timing.wallSeconds)).toFixed(2)}s | ${(Math.max(...samples.map(result => result.diff.timing.maxRssKiB)) / 1024).toFixed(0)} MiB |`);
  }
  const summary = `Native ${process.arch}, four allowed CPUs, three samples per variant in ABBAAB order. Both variants use identical pinned Kitchen beta17 bytes with sparse deterministic edits. Six roundtrips and baseline application of a candidate patch passed.\n\n${lines.join('\n')}\n`;
  writeFileSync(join(output, 'summary.md'), summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  console.log(summary);
} catch (error) {
  reports.failure = { message: error.message, stack: error.stack, memory: memory() };
  save();
  throw error;
}
