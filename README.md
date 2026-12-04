# zig-bsdiff

Fast binary diff/patch implementation in Zig with zstd compression.

This is a high-performance port of bsdiff/bspatch that uses zstd compression instead of bzip2, providing better compression ratios and faster decompression speeds.

zig-bsdiff powers [Electrobun](https://github.com/blackboardsh/electrobun/)'s batteries-included update api delivering update patches as small as 4KB for your apps.

## Features

- **Fast**: Optimized with SIMD operations and efficient algorithms
- **Small patches**: Uses zstd compression for minimal patch sizes
- **Cross-platform**: Works on Linux, macOS, and Windows
- **Multi-threaded**: Parallel matching and compression, plus parallel suffix generation on Linux ARM64
- **TRDIFF10 format**: Compatible format with zstd compression

We built this to power the built-in update diffing in Electrobun apps where it's used to diff the tar file of two versions of your app.

Hence TRDIFF (TR for Tar)

## Installation

Download pre-built binaries from the [GitHub Releases](https://github.com/blackboardsh/zig-bsdiff/releases) page.

Available for:
- macOS (arm64, x64)
- Linux (arm64, x64)
- Windows (x64, arm64)

Windows ARM64 builds use Zig 0.17.0 with an explicit target:
run `node scripts/setup.js --target=aarch64-windows-msvc`, then
`zig build -Dtarget=aarch64-windows-msvc -Doptimize=ReleaseFast -Dcpu=baseline`.
Install the Visual Studio ARM64 C++ build tools and Windows SDK first.
Setup verifies the pinned libsais source and rebuilds it when the target,
compiler flags, source pin, or wrapper changes. The C library and Zig code use
the same target and baseline CPU: Linux ARM64 builds are native ARM64 throughout.
Use
`zig build test-build -Dtarget=aarch64-windows-msvc` to create a test executable
for an ARM64 machine. Release publication waits for native ARM64 unit tests
and a roundtrip using the packaged bsdiff/bspatch executables.

Extract the tarball for your platform:

```bash
tar -xzf zig-bsdiff-darwin-arm64.tar.gz
```

This will give you two binaries, `bsdiff` and `bspatch`, and `LICENSE.libsais`
for the bundled suffix-array library.
Linux ARM64 releases also include `LICENSE.openmp` for the statically linked
LLVM OpenMP runtime. No extra runtime installation is needed.

## Usage

### Create a patch

```bash
./bsdiff oldfile newfile patchfile --use-zstd
```

The `--use-zstd` flag creates patches with zstd compression (TRDIFF10 format). Without it, creates traditional bsdiff patches with bzip2 compression.

### Apply a patch

```bash
./bspatch oldfile newfile patchfile
```

Automatically detects the patch format (zstd or bzip2).

## Building from Source

### Prerequisites

- Bun (or Node.js)
- Git
- Zig 0.17.0 (downloaded automatically by setup)
- CMake, Ninja, and Python 3 for Linux ARM64 musl builds

### Build Steps

```bash
# Clone the repository
git clone https://github.com/blackboardsh/zig-bsdiff.git
cd zig-bsdiff

# Setup (vendors Zig and initializes submodules)
bun run setup

# Build
bun run build

# Or build with optimizations
bun run build:release

# Test
bun run zig-test

# End to End test
bun run test

# Dev (runs everything [setup, build, tests, end to end test])
bun dev
```

The binaries will be in `zig-out/bin/`.

To build the Linux ARM64 release backend, use the same explicit target for setup
and Zig:

```bash
node scripts/setup.js --target=aarch64-linux
vendors/zig/zig build -Dtarget=aarch64-linux -Dcpu=baseline -Doptimize=ReleaseFast
```

This builds pinned libsais 2.12.3 and a static LLVM OpenMP 22.1.8 runtime.
Suffix generation uses up to 16 available CPUs for inputs of at least 1 MiB;
`OMP_NUM_THREADS` can lower that limit. Smaller inputs and other release targets
use the serial backend. Explicit GNU/Linux targets also stay serial. Matching
and compression remain parallel on all platforms. Setup validates source and
runtime checksums and invalidates cached libraries when backend settings change.

## How it Works

Based on Colin Percival's bsdiff algorithm with modifications:

1. **Suffix array construction** - Builds a sorted index of all file positions
2. **Matching** - Finds the longest matching sequences between old and new files
3. **Diff generation** - Creates three streams:
   - Control: Copy/insert instructions
   - Diff: Byte-wise differences for matched sections
   - Extra: New data to insert
4. **Compression** - Compresses all three streams with zstd

The result is a small patch file that can efficiently update the old file to the new version.

## Performance

Compared to traditional bsdiff:

- **Compression**: zstd provides similar or better compression ratios
- **Speed**: ~2-3x faster decompression (zstd vs bzip2)
- **Memory**: Efficient memory usage with streaming compression

Benchmark diffing two 50MB app tarballs:
- Patch size: ~8MB (zstd) vs ~9MB (bzip2)
- Generation time: ~3s
- Application time: ~1s (zstd) vs ~2.5s (bzip2)

## License

MIT - Based on Colin Percival's original bsdiff (BSD licensed)

## Credits

- Original bsdiff algorithm: Colin Percival (2003-2005)
- Zig port with zstd: Yoav Givati / Blackboard Technologies (2024)
- zstd compression: Facebook/Meta
