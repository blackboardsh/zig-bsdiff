#!/usr/bin/env node
/**
 * Setup script for zig-bsdiff development
 * - Initializes git submodules (zstd)
 * - Vendors Zig compiler if not already present
 * - Vendors libsais for fast suffix array construction
 * Based on electrobun and colab's vendoring approach
 */

import { execFileSync, execSync } from 'child_process';
import { existsSync, mkdirSync, renameSync, rmSync, unlinkSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { resolveBuildTarget } from './build-target.js';
import { ensureLibsaisSource, libsaisBuildKey } from './libsais-source.js';
import { libsaisBackend } from './build-backend.js';
import { buildOpenmp } from './setup-openmp.js';

const ZIG_VERSION = '0.17.0';

async function initSubmodules() {
  console.log('Initializing git submodules...');
  try {
    execSync('git submodule update --init --recursive', { stdio: 'inherit' });
    console.log('✓ Submodules initialized');
  } catch (error) {
    console.error('Failed to initialize submodules:', error.message);
    process.exit(1);
  }
}

async function vendorLibsais() {
  const libsaisDir = join(process.cwd(), 'vendors', 'libsais');
  const libsaisLib = join(libsaisDir, 'libsais.a');
  const targetStamp = join(libsaisDir, '.build-target');
  const zigTarget = resolveBuildTarget();
  const backend = libsaisBackend(zigTarget);
  const wrapperDir = join(process.cwd(), 'src', 'libsais-wrapper');
  // Compile for the artifact, which may differ from the compiler's host.
  const cflags = ['-target', zigTarget, '-mcpu=baseline', '-c', '-O3', '-std=c99'];
  const platform = process.platform;

  console.log('Vendoring libsais...');

  try {
    // Check the actual source contents before trusting a compiled cache. A
    // version change must replace old sources, not just change the build stamp.
    if (ensureLibsaisSource(libsaisDir)) console.log('✓ Pinned libsais source verified and installed');
    let runtime = null;
    if (backend.name === 'openmp') {
      const runtimeDir = buildOpenmp({ target: backend.runtimeTarget, jobs: 4 });
      const receipt = JSON.parse(readFileSync(join(runtimeDir, 'receipt.json'), 'utf8'));
      runtime = { key: receipt.key, identity: receipt.identity, files: receipt.files };
      cflags.push('-DLIBSAIS_OPENMP', '-fopenmp', '-I', join(runtimeDir, 'include'));
    }
    const buildKey = libsaisBuildKey({ target: zigTarget, zigVersion: ZIG_VERSION, cflags, wrapperDir, backend, runtime });
    if (existsSync(libsaisLib) && existsSync(targetStamp) && readFileSync(targetStamp, 'utf8') === buildKey) {
      console.log('✓ libsais already vendored and compiled');
      return;
    }

    // Compile libsais using the vendored Zig's clang (`zig cc`) on every
    // platform. This used to call out to `gcc`/`clang` from PATH (and required
    // installing MinGW on Windows CI), but that produced binaries that included
    // post-baseline x86 instructions on some MinGW-w64 distributions, crashing
    // with STATUS_ILLEGAL_INSTRUCTION on hosts without those instructions
    // (e.g. ARM64 Windows running x64 under emulation, or older Intel CPUs).
    // Using zig's bundled clang gives us:
    //   - one toolchain on every CI host (no `choco install mingw` step)
    //   - the same baseline x86_64 ISA as `zig build -Dcpu=baseline` produces
    //     for the surrounding zig code, so the linked binary is uniformly
    //     baseline-safe.
    // The archive uses the same target and ABI as the surrounding Zig build.
    console.log('Compiling libsais with zig cc...');

    const zigBinary = platform === 'win32' ? 'zig.exe' : 'zig';
    const zigPath = join(process.cwd(), 'vendors', 'zig', zigBinary);
    // Invalidate the old stamp before rebuilding, including failed rebuilds.
    if (existsSync(targetStamp)) unlinkSync(targetStamp);

    // Compile libsais source files
    execFileSync(zigPath,
      ['cc', ...cflags, join(libsaisDir, 'libsais.c'), '-o', join(libsaisDir, 'libsais.o')],
      { stdio: 'inherit' }
    );
    execFileSync(zigPath,
      ['cc', ...cflags, join(libsaisDir, 'libsais64.c'), '-o', join(libsaisDir, 'libsais64.o')],
      { stdio: 'inherit' }
    );

    // Compile wrapper with include path to libsais headers
    execFileSync(zigPath,
      ['cc', ...cflags, '-I', libsaisDir, join(wrapperDir, 'zig_wrapper.c'), '-o', join(libsaisDir, 'zig_wrapper.o')],
      { stdio: 'inherit' }
    );

    // Create static library using zig's bundled llvm-ar (works on every
    // platform without depending on a system `ar`).
    execFileSync(zigPath,
      ['ar', 'rcs', libsaisLib, ...['libsais.o', 'libsais64.o', 'zig_wrapper.o'].map((name) => join(libsaisDir, name))],
      { stdio: 'inherit' }
    );
    writeFileSync(targetStamp, buildKey);

    // Clean up object files
    const objFiles = ['libsais.o', 'libsais64.o', 'zig_wrapper.o'];
    for (const obj of objFiles) {
      const objPath = join(libsaisDir, obj);
      if (existsSync(objPath)) {
        unlinkSync(objPath);
      }
    }

    console.log('✓ libsais compiled');
  } catch (error) {
    console.error('Failed to vendor/compile libsais:', error.message);
    process.exit(1);
  }
}

async function vendorZig() {
  const platform = process.platform;
  const zigBinary = platform === 'win32' ? 'zig.exe' : 'zig';
  const zigBinPath = join(process.cwd(), 'vendors', 'zig', zigBinary);

  // Existing checkouts must upgrade their vendored compiler too.
  if (existsSync(zigBinPath)) {
    try {
      const installedVersion = execFileSync(zigBinPath, ['version'], { encoding: 'utf8' }).trim();
      if (installedVersion === ZIG_VERSION) {
        console.log(`✓ Zig ${ZIG_VERSION} already vendored`);
        return;
      }
      console.log(`Replacing Zig ${installedVersion} with ${ZIG_VERSION}...`);
    } catch {
      console.log('Replacing unusable vendored Zig compiler...');
    }
  }

  console.log('Vendoring Zig compiler...');

  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';

  try {
    const vendorsDir = join(process.cwd(), 'vendors', 'zig');
    rmSync(vendorsDir, { recursive: true, force: true });
    mkdirSync(vendorsDir, { recursive: true });

    if (platform === 'darwin') {
      const url = `https://ziglang.org/download/${ZIG_VERSION}/zig-${arch}-macos-${ZIG_VERSION}.tar.xz`;
      execSync(
        `curl -L ${url} | tar -xJ --strip-components=1 -C vendors/zig zig-${arch}-macos-${ZIG_VERSION}/zig zig-${arch}-macos-${ZIG_VERSION}/lib zig-${arch}-macos-${ZIG_VERSION}/doc`,
        { stdio: 'inherit' }
      );
      console.log('✓ Zig vendored for macOS');
    } else if (platform === 'linux') {
      const url = `https://ziglang.org/download/${ZIG_VERSION}/zig-${arch}-linux-${ZIG_VERSION}.tar.xz`;
      execSync(
        `curl -L ${url} | tar -xJ --strip-components=1 -C vendors/zig zig-${arch}-linux-${ZIG_VERSION}/zig zig-${arch}-linux-${ZIG_VERSION}/lib zig-${arch}-linux-${ZIG_VERSION}/doc`,
        { stdio: 'inherit' }
      );
      console.log('✓ Zig vendored for Linux');
    } else if (platform === 'win32') {
      const zigFolder = `zig-${arch}-windows-${ZIG_VERSION}`;
      const zipPath = join(process.cwd(), 'vendors', 'zig.zip');
      const tempDir = join(process.cwd(), 'vendors', 'zig-temp');

      // Download zip file
      execFileSync('curl.exe',
        ['--fail', '--location', `https://ziglang.org/download/${ZIG_VERSION}/${zigFolder}.zip`, '--output', zipPath],
        { stdio: 'inherit' }
      );

      // Windows ships bsdtar with ZIP support. Avoid loading PowerShell 7's
      // Archive module inside Windows PowerShell 5, which fails on CI images
      // whose inherited PSModulePath includes both installations.
      rmSync(tempDir, { recursive: true, force: true });
      mkdirSync(tempDir, { recursive: true });
      execFileSync('tar.exe', ['-xf', zipPath, '-C', tempDir], { stdio: 'inherit' });
      for (const name of ['zig.exe', 'lib']) {
        renameSync(join(tempDir, zigFolder, name), join(vendorsDir, name));
      }

      // Clean up
      if (existsSync(zipPath)) {
        unlinkSync(zipPath);
      }
      if (existsSync(tempDir)) {
        rmSync(tempDir, { recursive: true, force: true });
      }

      console.log('✓ Zig vendored for Windows');
    } else {
      console.error(`Unsupported platform: ${platform}`);
      process.exit(1);
    }
    const installedVersion = execFileSync(zigBinPath, ['version'], { encoding: 'utf8' }).trim();
    if (installedVersion !== ZIG_VERSION) {
      throw new Error(`Expected Zig ${ZIG_VERSION}, got ${installedVersion}`);
    }
  } catch (error) {
    console.error('Failed to vendor Zig:', error.message);
    process.exit(1);
  }
}

async function setup() {
  await initSubmodules();
  await vendorZig();
  await vendorLibsais();
  console.log('\n✅ Setup complete! You can now run: npm run build');
}

setup().catch((err) => {
  console.error('Error:', err);
  process.exit(1);
});
