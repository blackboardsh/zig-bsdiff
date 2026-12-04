// Simple C wrapper for libsais64 to ensure clean ABI for Zig
#ifdef LIBSAIS_OPENMP
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#endif
#include "libsais64.h"
#include "zig_wrapper.h"
#include <stddef.h>
#include <stdint.h>
#ifdef LIBSAIS_OPENMP
#include <omp.h>
#include <sched.h>
#endif

// Wrapper function with explicit types and no macros
int64_t zig_libsais64_wrapper(
    const uint8_t * T,
    int64_t * SA,
    int64_t n
) {
    // Call libsais64 with default parameters
    // fs=0 means no extra space, freq=NULL means no frequency table
    return zig_libsais64_parallel_wrapper(T, SA, n, 1, NULL);
}

int64_t zig_libsais64_parallel_wrapper(
    const uint8_t * T,
    int64_t * SA,
    int64_t n,
    int32_t available_cpus,
    int32_t * requested_threads
) {
    if (requested_threads != NULL) *requested_threads = 1;
#ifdef LIBSAIS_OPENMP
    // Even the serial API of an OpenMP build can enter a serialized runtime
    // region and bind the calling thread. Save its mask before any library or
    // runtime call so later Zig workers inherit the original CPU access.
    cpu_set_t original_affinity;
    if (sched_getaffinity(0, sizeof(original_affinity), &original_affinity) != 0) return -3;

    int32_t threads = 1;
    // Use the serial algorithm for small inputs or single-CPU processes. 16 is
    // the largest configuration qualified on the full application fixture.
    if (n >= 1024 * 1024 && available_cpus > 1) {
        threads = available_cpus < 16 ? available_cpus : 16;
        const int max_threads = omp_get_max_threads();
        const int processors = omp_get_num_procs();
        if (threads > max_threads) threads = max_threads;
        if (threads > processors) threads = processors;
        if (threads < 1) threads = 1;
    }
    if (requested_threads != NULL) *requested_threads = threads;

    // The runtime may supply fewer workers (e.g. OMP_THREAD_LIMIT=1).
    const int64_t result = threads > 1
        ? libsais64_omp(T, SA, n, 0, NULL, threads)
        : libsais64(T, SA, n, 0, NULL);

    // Put idle parallel workers to sleep before Zig's diff/compression threads
    // start. Restore affinity last on every path, including rejected inputs and
    // the serial algorithm. Never silently leave the caller's mask narrowed.
    if (threads > 1) (void)omp_pause_resource_all(omp_pause_soft);
    if (sched_setaffinity(0, sizeof(original_affinity), &original_affinity) != 0) return -3;
    return result;
#else
    (void)available_cpus;
    return libsais64(T, SA, n, 0, NULL);
#endif
}

// Constructs the permuted longest common prefix array (PLCP)
int64_t zig_libsais64_plcp(
    const uint8_t * T,
    const int64_t * SA,
    int64_t * PLCP,
    int64_t n
) {
    return libsais64_plcp(T, SA, PLCP, n);
}

// Constructs the longest common prefix array (LCP) from PLCP
int64_t zig_libsais64_lcp(
    const int64_t * PLCP,
    const int64_t * SA,
    int64_t * LCP,
    int64_t n
) {
    return libsais64_lcp(PLCP, SA, LCP, n);
}
