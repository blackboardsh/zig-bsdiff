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
const mode = options.mode ?? 'comparison';
const cpuCount = Number(options.cpus ?? (mode === 'production-arm' ? 16 : 4));
const streamPatcher = options['stream-patcher'] ? resolve(options['stream-patcher']) : null;
const streamSource = options['stream-source'] ? resolve(options['stream-source']) : null;
assert.ok(['comparison', 'production-arm'].includes(mode), 'Expected comparison or production-arm mode');
assert.ok([4, 16].includes(cpuCount), 'Expected 4 or 16 logical CPUs');
mkdirSync(output, { recursive: true });
const results = [];
const reports = {};
const sequence = ['baseline', 'candidate', 'candidate', 'baseline', 'baseline', 'candidate'];
const sourceDirectories = { baseline, candidate };
const binaryPath = (label, name) => join(sourceDirectories[label], ...(label === 'candidate' && mode === 'production-arm' ? ['dist'] : ['zig-out', 'bin']), name);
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
  const suffix = log.match(/Suffix array backend: (OpenMP|serial), requested threads: (\d+)/);
  return {
    suffixSeconds: number(/Suffix array built in ([\d.]+)s/),
    diffSeconds: number(/Diff phase: ([\d.]+)s/),
    compressionSeconds: number(/Compression: ([\d.]+)s/),
    diffChunks: number(/Parallel diff with (\d+) chunks/),
    cpuCount: number(/CPUs: (\d+)/),
    suffixBackend: suffix?.[1] ?? null,
    suffixRequestedThreads: suffix ? Number(suffix[2]) : null,
  };
}
function measured(executable, args, prefix, cpuList, overrides = {}) {
  const timePath = join(output, `${prefix}.time.txt`);
  const start = performance.now();
  // GNU timeout kills the whole process group, including time/taskset/CLI.
  const inherited = mode === 'production-arm'
    ? Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OMP_|KMP_|GOMP_)/.test(key)))
    : process.env;
  const environment = { ...inherited, LC_ALL: 'C', ...overrides };
  const result = spawnSync('timeout', ['--signal=TERM', '--kill-after=10s', '10m', '/usr/bin/time', '--format=%e %U %S %M %x', '--output', timePath, 'taskset', '--cpu-list', cpuList, executable, ...args], {
    encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
    env: environment,
  });
  const log = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  writeFileSync(join(output, `${prefix}.log`), log);
  const rawTime = existsSync(timePath) ? readFileSync(timePath, 'utf8').trim() : '';
  const values = rawTime.split('\n').at(-1).trim().split(/\s+/).map(Number);
  const timing = values.length === 5 && values.every(Number.isFinite) ? {
    wallSeconds: values[0], userSeconds: values[1], systemSeconds: values[2], maxRssKiB: values[3], exitStatus: values[4],
  } : { rawTime };
  return { status: result.status, signal: result.signal, error: result.error?.message, wallSeconds: (performance.now() - start) / 1000, timing, log,
    openmpEnvironment: Object.fromEntries(Object.entries(environment).filter(([key]) => /^(OMP_|KMP_|GOMP_)/.test(key))) };
}

try {
  assert.equal(process.platform, 'linux', 'Use a native Linux runner');
  assert.ok(['arm64', 'x64'].includes(process.arch));
  assert.equal(text('uname', ['-m']), process.arch === 'arm64' ? 'aarch64' : 'x86_64');
  if (mode === 'production-arm') {
    assert.equal(process.arch, 'arm64');
    assert.equal(cpuCount, 16);
    assert.equal(process.env.BENCHMARK_PROVIDER, 'namespace');
    assert.equal(process.env.BENCHMARK_RUNNER_LABEL, 'namespace-profile-linux-arm');
    assert.equal(text('git', ['rev-parse', 'HEAD'], baseline), 'f8b30fa6a696da7a1886a3a23d38df2ee9323f76');
    assert.ok(streamPatcher && streamSource, 'Production qualification requires the actual Electrobun streaming reader');
  }
  const status = readFileSync('/proc/self/status', 'utf8');
  const allowed = status.match(/^Cpus_allowed_list:\s*(.+)$/m)?.[1];
  assert.ok(allowed, 'Kernel CPU affinity list');
  const cpus = allowed.split(',').flatMap(range => {
    const [first, last = first] = range.split('-').map(Number);
    return Array.from({ length: last - first + 1 }, (_, index) => first + index);
  });
  assert.ok(cpus.length >= cpuCount, `${cpuCount} available CPUs required for controlled comparison`);
  const cpuList = cpus.slice(0, cpuCount).join(',');
  const cpuMax = optionalFile('/sys/fs/cgroup/cpu.max');
  if (cpuMax && !cpuMax.startsWith('max ')) {
    const [quota, period] = cpuMax.trim().split(/\s+/).map(Number);
    assert.ok(quota / period >= cpuCount, 'Cgroup CPU quota must cover the selected CPUs');
  }
  reports.configuration = { mode, cpuCount, externalPrefault: false, openmpPolicy: mode === 'production-arm' ? 'shipped defaults; unset OMP/KMP/GOMP tuning except limited smoke' : 'inherited environment' };
  reports.host = {
    architecture: process.arch, node: process.version, uname: text('uname', ['-a']),
    lscpu: text('lscpu', ['--json']), cpuinfo: optionalFile('/proc/cpuinfo'),
    allowedCpus: allowed, benchmarkCpus: cpuList,
    cpuMax, memoryMax: optionalFile('/sys/fs/cgroup/memory.max'),
    memoryBefore: memory(),
    runner: { name: process.env.RUNNER_NAME, os: process.env.RUNNER_OS, arch: process.env.RUNNER_ARCH, image: process.env.ImageOS, imageVersion: process.env.ImageVersion, runId: process.env.GITHUB_RUN_ID, runAttempt: process.env.GITHUB_RUN_ATTEMPT },
  };
  save();

  if (streamPatcher) {
    assert.ok(streamSource, 'Streaming reader requires pinned source checkout');
    const commit = text('git', ['rev-parse', 'HEAD'], streamSource);
    assert.equal(commit, 'c81a043fb3ee16d0bee477ecde08b915404725d1');
    reports.streamingReader = {
      repository: 'blackboardsh/electrobun', commit,
      sourceSha256: await digest(join(streamSource, 'package', 'src', 'extractor', 'stream_patch.zig')),
      harnessSha256: await digest(resolve('benchmark-stream/check.zig')),
      binary: { ...elf(streamPatcher), sha256: await digest(streamPatcher) },
    };
    save();
  }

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
      const path = binaryPath(label, name);
      binaries[name] = { ...elf(path), sha256: await digest(path) };
      if (label === 'candidate' && mode === 'production-arm') {
        assert.equal(binaries[name].sha256, await digest(join(directory, 'zig-out', 'bin', name)), 'Packaged CLI must match the built executable');
      }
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

  assert.equal(manifest.old.bytes, 858900480);
  assert.equal(manifest.old.sha256, 'd706c9eb542fdcf518ead13d1ac0646bfa1546fd958a32abb792f3d7ed2d45f4');
  assert.equal(manifest.new.sha256, 'c6acc81634b73e40fcb10b547e85c0b7d11159f7ee0a8486f1d969832d6c35b7');
  // Fixture preparation already verified these hashes. Qualification does no
  // extra read warmup or prefault before timing the actual production CLI.
  // Hash both files after measurements to verify they remained identical.
  for (const [path, expected] of [[oldFile, manifest.old], [newFile, manifest.new]]) {
    assert.equal(statSync(path).size, expected.bytes);
    if (mode === 'comparison') assert.equal(await digest(path), expected.sha256);
  }
  if (mode === 'production-arm') {
    const smallOld = Buffer.alloc(2 * 1024 * 1024);
    let state = 0x1286abcd;
    for (let index = 0; index < smallOld.length; index++) {
      state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
      smallOld[index] = state & 255;
    }
    const smallNew = Buffer.concat([smallOld, Buffer.from('\nlimited-runtime patch smoke\n')]);
    for (let offset = 4096; offset < smallOld.length; offset += 65536) smallNew[offset] ^= 0x7f;
    const original = join(fixtures, 'limited-old.bin');
    const updated = join(fixtures, 'limited-new.bin');
    const patch = join(fixtures, 'limited.patch');
    const restored = join(fixtures, 'limited-restored.bin');
    writeFileSync(original, smallOld);
    writeFileSync(updated, smallNew);
    const limited = reports.limitedRuntime = {
      oldBytes: smallOld.length, newBytes: smallNew.length,
      oldSha256: createHash('sha256').update(smallOld).digest('hex'),
      newSha256: createHash('sha256').update(smallNew).digest('hex'),
      runtimeThreadLimit: 1, actualTeamObserved: false,
    };
    limited.diff = measured(binaryPath('candidate', 'bsdiff'), [original, updated, patch, '--use-zstd'], 'limited-runtime-diff', cpuList, { OMP_THREAD_LIMIT: '1' });
    const log = limited.diff.log;
    delete limited.diff.log;
    save();
    assert.equal(limited.diff.status, 0, 'Limited-runtime production bsdiff smoke failed');
    limited.phases = phases(log);
    assert.equal(limited.phases.suffixBackend, 'OpenMP');
    assert.equal(limited.phases.suffixRequestedThreads, 16);
    assert.equal(limited.phases.cpuCount, 16);
    assert.deepEqual(limited.diff.openmpEnvironment, { OMP_THREAD_LIMIT: '1' });
    limited.patch = { bytes: statSync(patch).size, sha256: await digest(patch) };
    for (const label of Object.keys(sourceDirectories)) {
      const applied = measured(binaryPath(label, 'bspatch'), [original, restored, patch], `limited-runtime-${label}-apply`, cpuList);
      delete applied.log;
      limited[`${label}Apply`] = applied;
      save();
      assert.equal(applied.status, 0, `Limited-runtime ${label} bspatch smoke failed`);
      execFileSync('cmp', ['--silent', updated, restored]);
      assert.equal(await digest(restored), limited.newSha256);
      limited[`${label}Roundtrip`] = true;
      rmSync(restored);
    }
    for (const path of [original, updated, patch]) rmSync(path);
    save();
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
    sample.diff = measured(binaryPath(label, 'bsdiff'), [oldFile, newFile, patch, '--use-zstd'], prefix, cpuList);
    const log = sample.diff.log;
    delete sample.diff.log;
    sample.memoryAfterDiff = memory();
    save();
    assert.equal(sample.diff.status, 0, `${prefix}: bsdiff failed; see saved log`);
    sample.phases = phases(log);
    assert.equal(sample.phases.cpuCount, cpuCount);
    assert.equal(sample.phases.diffChunks, cpuCount);
    if (mode === 'production-arm') {
      assert.deepEqual(sample.diff.openmpEnvironment, {}, 'Measure shipped OpenMP defaults without diagnostic tuning');
      if (label === 'candidate') {
        assert.equal(sample.phases.suffixBackend, 'OpenMP');
        assert.equal(sample.phases.suffixRequestedThreads, 16);
      }
    }
    sample.patch = { bytes: statSync(patch).size, sha256: await digest(patch) };
    sample.patchApply = measured(binaryPath(label, 'bspatch'), [oldFile, restored, patch], `${prefix}-apply`, cpuList);
    delete sample.patchApply.log;
    save();
    assert.equal(sample.patchApply.status, 0, `${prefix}: bspatch failed`);
    execFileSync('cmp', ['--silent', newFile, restored]);
    sample.restoredSha256 = await digest(restored);
    assert.equal(sample.restoredSha256, manifest.new.sha256);
    sample.roundtrip = true;
    rmSync(restored);
    if (label === 'candidate' && counts[label] === 1) {
      sample.baselinePatchApply = measured(binaryPath('baseline', 'bspatch'), [oldFile, restored, patch], `${prefix}-baseline-apply`, cpuList);
      delete sample.baselinePatchApply.log;
      save();
      assert.equal(sample.baselinePatchApply.status, 0, 'Baseline bspatch must apply candidate patch');
      execFileSync('cmp', ['--silent', newFile, restored]);
      sample.baselineRoundtrip = true;
      rmSync(restored);
      if (streamPatcher) {
        sample.streamingApply = measured(streamPatcher, [oldFile, patch, restored], `${prefix}-streaming-apply`, cpuList);
        delete sample.streamingApply.log;
        save();
        assert.equal(sample.streamingApply.status, 0, 'Actual Electrobun streaming reader must apply the full candidate patch');
        execFileSync('cmp', ['--silent', newFile, restored]);
        sample.streamingRestoredSha256 = await digest(restored);
        assert.equal(sample.streamingRestoredSha256, manifest.new.sha256);
        sample.streamingRoundtrip = true;
        rmSync(restored);
      }
    }
    rmSync(patch);
    sample.memoryAfter = memory();
    save();
    console.log(JSON.stringify({ label, repetition: counts[label], ...sample.phases, ...sample.diff.timing, patchBytes: sample.patch.bytes, roundtrip: true }));
  }
  for (const [path, expected] of [[oldFile, manifest.old], [newFile, manifest.new]]) {
    assert.equal(await digest(path), expected.sha256);
  }
  reports.inputsUnchanged = true;
  reports.complete = true;
  reports.memoryAfter = memory();
  save();
  const median = numbers => [...numbers].sort((a, b) => a - b)[Math.floor(numbers.length / 2)];
  const lines = ['| Variant | Suffix median | Diff median | Compression median | CLI median | Max RSS |', '|---|---:|---:|---:|---:|---:|'];
  for (const label of ['baseline', 'candidate']) {
    const samples = results.filter(result => result.label === label);
    lines.push(`| ${label} | ${median(samples.map(result => result.phases.suffixSeconds)).toFixed(2)}s | ${median(samples.map(result => result.phases.diffSeconds)).toFixed(2)}s | ${median(samples.map(result => result.phases.compressionSeconds)).toFixed(2)}s | ${median(samples.map(result => result.diff.timing.wallSeconds)).toFixed(2)}s | ${(Math.max(...samples.map(result => result.diff.timing.maxRssKiB)) / 1024).toFixed(0)} MiB |`);
  }
  const summary = `Native ${process.arch}, ${cpuCount} allowed CPUs, ${mode} mode, three samples per variant in ABBAAB order. Both variants use identical pinned Kitchen beta17 bytes with sparse deterministic edits. Six roundtrips and baseline application of a candidate patch passed.${mode === 'production-arm' ? ' Production OpenMP defaults were used without diagnostic binding or prefault. The additional >1MiB OMP_THREAD_LIMIT=1 CLI roundtrip passed with both candidate and old bspatch; the log reports requested threads, not an observed runtime team. The actual pinned Electrobun streaming reader also restored the full candidate patch byte-for-byte.' : ''}\n\n${lines.join('\n')}\n`;
  writeFileSync(join(output, 'summary.md'), summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  console.log(summary);
} catch (error) {
  reports.failure = { message: error.message, stack: error.stack, memory: memory() };
  save();
  throw error;
}
