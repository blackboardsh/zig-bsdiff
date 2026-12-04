const std = @import("std");

pub fn build(b: *std.Build) void {
    // zig build -Doptimize=Debug to enable debug mode
    const target = b.standardTargetOptions(.{});
    const optimize = b.standardOptimizeOption(.{});
    // Keep in sync with scripts/build-backend.js: only Linux ARM musl has a
    // qualified parallel suffix backend. GNU builds and other targets remain
    // serial. Setup compiles the runtime for the exact requested target.
    const suffix_openmp = target.result.cpu.arch == .aarch64 and
        target.result.os.tag == .linux and target.result.abi == .musl;

    const zstd_translation = b.addTranslateC(.{
        .root_source_file = b.path("zstd/lib/zstd.h"),
        .target = target,
        .optimize = optimize,
    });
    const zstd_bindings = zstd_translation.createModule();

    const libsais_translation = b.addTranslateC(.{
        .root_source_file = b.path("src/libsais-wrapper/zig_wrapper.h"),
        .target = target,
        .optimize = optimize,
    });
    libsais_translation.addIncludePath(b.path("vendors/libsais"));
    const libsais_bindings = libsais_translation.createModule();

    // Link pre-compiled libsais (compiled with `zig cc` during setup)
    // Note: We don't use Zig's build system to compile libsais because it has
    // incompatibilities. Instead, setup.js compiles it with `zig cc`.

    const zstd_module = b.createModule(.{
        .target = target,
        .optimize = optimize,
        .link_libc = true,
    });

    // Disable assembly optimizations to avoid linking issues with missing HUF assembly functions
    zstd_module.addCMacro("ZSTD_DISABLE_ASM", "1");

    zstd_module.addCSourceFiles(.{
        .files = &[_][]const u8{
            "zstd/lib/common/debug.c",
            "zstd/lib/common/entropy_common.c",
            "zstd/lib/common/error_private.c",
            "zstd/lib/common/fse_decompress.c",
            "zstd/lib/common/pool.c",
            "zstd/lib/common/threading.c",
            "zstd/lib/common/xxhash.c",
            "zstd/lib/common/zstd_common.c",

            "zstd/lib/compress/fse_compress.c",
            "zstd/lib/compress/hist.c",
            "zstd/lib/compress/huf_compress.c",
            "zstd/lib/compress/zstd_compress_literals.c",
            "zstd/lib/compress/zstd_compress_sequences.c",
            "zstd/lib/compress/zstd_compress_superblock.c",
            "zstd/lib/compress/zstd_compress.c",
            "zstd/lib/compress/zstd_double_fast.c",
            "zstd/lib/compress/zstd_fast.c",
            "zstd/lib/compress/zstd_lazy.c",
            "zstd/lib/compress/zstd_ldm.c",
            "zstd/lib/compress/zstd_opt.c",
            "zstd/lib/compress/zstd_preSplit.c",
            "zstd/lib/compress/zstdmt_compress.c",

            // zig tree shakes so bspatch and bsdiff only ends up with the zstd stuff they actually use
            "zstd/lib/decompress/zstd_decompress.c",
            "zstd/lib/decompress/zstd_ddict.c",
            "zstd/lib/decompress/zstd_decompress_block.c",
            "zstd/lib/decompress/huf_decompress.c",
        },
    });

    const libzstd = b.addLibrary(.{
        .name = "zstd",
        .linkage = .static,
        .root_module = zstd_module,
    });

    const bsdiff_module = b.createModule(.{
        .root_source_file = b.path("bsdiff.zig"),
        .target = target,
        .optimize = optimize,
    });
    bsdiff_module.linkLibrary(libzstd);
    bsdiff_module.addObjectFile(b.path("vendors/libsais/libsais.a"));
    if (suffix_openmp) linkSuffixRuntime(b, bsdiff_module);
    bsdiff_module.addImport("zstd", zstd_bindings);
    bsdiff_module.addImport("libsais", libsais_bindings);

    const bsdiff = b.addExecutable(.{
        .name = "bsdiff",
        .root_module = bsdiff_module,
    });

    b.installArtifact(bsdiff);

    const bspatch_module = b.createModule(.{
        .root_source_file = b.path("bspatch.zig"),
        .target = target,
        .optimize = optimize,
    });
    bspatch_module.linkLibrary(libzstd);
    bspatch_module.addImport("zstd", zstd_bindings);

    const bspatch = b.addExecutable(.{
        .name = "bspatch",
        .root_module = bspatch_module,
    });

    b.installArtifact(bspatch);

    // Separate step to build only bspatch (used on Windows CI to rebuild with MSVC ABI
    // without triggering bsdiff's libsais link which requires MinGW)
    const bspatch_only = b.step("bspatch-only", "Build only bspatch");
    bspatch_only.dependOn(&b.addInstallArtifact(bspatch, .{}).step);

    const tests_module = b.createModule(.{
        .root_source_file = b.path("tests.zig"),
        .target = target,
        .optimize = optimize,
    });
    tests_module.addImport("zstd", zstd_bindings);
    tests_module.addImport("libsais", libsais_bindings);
    tests_module.linkLibrary(libzstd);
    tests_module.addObjectFile(b.path("vendors/libsais/libsais.a"));
    if (suffix_openmp) linkSuffixRuntime(b, tests_module);

    const tests = b.addTest(.{
        .root_module = tests_module,
    });

    const run_tests = b.addRunArtifact(tests);
    const test_step = b.step("test", "Run bsdiff/bspatch roundtrip tests");
    test_step.dependOn(&run_tests.step);
    const test_build_step = b.step("test-build", "Build tests for execution on the target machine");
    test_build_step.dependOn(&b.addInstallArtifact(tests, .{}).step);
}

fn linkSuffixRuntime(b: *std.Build, module: *std.Build.Module) void {
    module.addObjectFile(b.path("vendors/openmp/aarch64-linux/lib/libomp.a"));
    module.link_libc = true;
    // These resolve to Zig's static musl libraries, not an installed libomp or
    // C++ runtime. bspatch does not use the suffix backend and stays unchanged.
    for ([_][]const u8{ "pthread", "m", "dl" }) |library| {
        module.linkSystemLibrary(library, .{});
    }
}
