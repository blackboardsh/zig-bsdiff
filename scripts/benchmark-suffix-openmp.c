#define _POSIX_C_SOURCE 200809L
#include "libsais64.h"
#include "libsais.h"
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <omp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#ifndef LIBSAIS_OPENMP
#error "This diagnostic must compile libsais and the driver with LIBSAIS_OPENMP"
#endif

static const int64_t guard = INT64_C(0x25a34b61c89d07ef);

static void fail(const char *message) {
    fprintf(stderr, "%s\n", message);
    exit(1);
}

static double seconds(clockid_t clock) {
    struct timespec now;
    if (clock_gettime(clock, &now) != 0) fail("clock_gettime failed");
    return (double)now.tv_sec + (double)now.tv_nsec / 1e9;
}

static long max_rss_kib(void) {
    struct rusage usage;
    if (getrusage(RUSAGE_SELF, &usage) != 0) fail("getrusage failed");
    return usage.ru_maxrss; /* Linux reports KiB. */
}

static int probe_team(int requested) {
    int actual = 0;
    #pragma omp parallel num_threads(requested)
    {
        #pragma omp single
        actual = omp_get_num_threads();
    }
    return actual;
}

static void check_guards(const int64_t *allocation, size_t n) {
    if (allocation[0] != guard || allocation[n + 1] != guard) fail("suffix array boundary canary changed");
}

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IOLBF, 0);
    if (argc != 3 || (strcmp(argv[2], "full") != 0 && strcmp(argv[2], "limited") != 0)) {
        fail("Usage: benchmark-suffix-openmp <input-file> <full|limited>");
    }
    if (strcmp(LIBSAIS_VERSION_STRING, "2.12.3") != 0 || strcmp(LIBSAIS64_VERSION_STRING, "2.12.3") != 0) {
        fail("Expected pinned libsais 2.12.3 headers");
    }
    const int limited = strcmp(argv[2], "limited") == 0;
    const int fd = open(argv[1], O_RDONLY);
    struct stat info;
    if (fd < 0 || fstat(fd, &info) != 0 || !S_ISREG(info.st_mode)) fail("Cannot open regular input file");
    if (info.st_size < 1 || (uint64_t)info.st_size > UINT64_C(858900480)) fail("Input exceeds diagnostic size bound");
    const size_t n = (size_t)info.st_size;
    const size_t allocation_bytes = (n + 2) * sizeof(int64_t);
    const uint8_t *input = mmap(NULL, n, PROT_READ, MAP_PRIVATE, fd, 0);
    if (input == MAP_FAILED) fail("Cannot map input read-only");
    close(fd);
    int64_t *reference_allocation = NULL;
    int64_t *work_allocation = NULL;
    if (posix_memalign((void **)&reference_allocation, 64, allocation_bytes) != 0 ||
        posix_memalign((void **)&work_allocation, 64, allocation_bytes) != 0) fail("Cannot allocate suffix arrays");

    // Prefault both arrays and the read-only input before timed API calls.
    // This is an algorithm comparison, not an allocation/page-fault benchmark.
    memset(reference_allocation, 0xa5, allocation_bytes);
    memset(work_allocation, 0xa5, allocation_bytes);
    volatile uint64_t prefault = 0;
    for (size_t offset = 0; offset < n; offset += 4096) prefault += input[offset];
    prefault += input[n - 1];
    (void)prefault;
    reference_allocation[0] = reference_allocation[n + 1] = guard;
    work_allocation[0] = work_allocation[n + 1] = guard;
    int64_t *reference = reference_allocation + 1;
    int64_t *work = work_allocation + 1;

    if (omp_get_dynamic() != 0) fail("OMP_DYNAMIC must be FALSE");
    if (limited && omp_get_thread_limit() != 1) fail("Limited-runtime probe requires OMP_THREAD_LIMIT=1");
    printf("{\"type\":\"start\",\"mode\":\"%s\",\"libsaisVersion\":\"%s\",\"inputBytes\":%zu,"
           "\"arrayBytesEach\":%zu,\"mappedInputAndArrayBytes\":%zu,\"runtimeThreadLimit\":%d,"
           "\"runtimeNumProcs\":%d,\"runtimeDynamic\":%d,\"inputReadOnly\":true,\"prefaulted\":true}\n",
           argv[2], LIBSAIS_VERSION_STRING, n, allocation_bytes, n + 2 * allocation_bytes,
           omp_get_thread_limit(), omp_get_num_procs(), omp_get_dynamic());

    // Two serial brackets; ascending then descending OpenMP counts limit
    // ordering bias while retaining one exact serial reference in memory.
    const int full_sequence[] = {0, 1, 2, 4, 8, 16, 16, 8, 4, 2, 1, 0};
    const int limited_sequence[] = {0, 4, 4};
    const int *sequence = limited ? limited_sequence : full_sequence;
    const size_t count = limited ? sizeof(limited_sequence) / sizeof(limited_sequence[0]) : sizeof(full_sequence) / sizeof(full_sequence[0]);
    int exact_comparisons = 0;
    for (size_t sample = 0; sample < count; sample++) {
        const int requested = sequence[sample];
        int64_t *destination = sample == 0 ? reference : work;
        int64_t *allocation = sample == 0 ? reference_allocation : work_allocation;
        memset(destination, 0xa5, n * sizeof(int64_t));
        allocation[0] = allocation[n + 1] = guard;
        // The probe establishes the runtime's available team size, not the
        // number of useful workers in every internal libsais phase.
        const int team = requested == 0 ? 1 : probe_team(requested);
        if (team != (limited ? 1 : requested == 0 ? 1 : requested)) fail("Unexpected OpenMP probe team size");
        printf("{\"type\":\"sample-start\",\"order\":%zu,\"api\":\"%s\",\"requestedThreads\":%d,\"teamProbeThreads\":%d}\n",
               sample + 1, requested == 0 ? "libsais64" : "libsais64_omp", requested == 0 ? 1 : requested, team);
        const double wall_start = seconds(CLOCK_MONOTONIC);
        const double cpu_start = seconds(CLOCK_PROCESS_CPUTIME_ID);
        const int64_t result = requested == 0
            ? libsais64(input, destination, (int64_t)n, 0, NULL)
            : libsais64_omp(input, destination, (int64_t)n, 0, NULL, requested);
        const double cpu_time = seconds(CLOCK_PROCESS_CPUTIME_ID) - cpu_start;
        const double wall_time = seconds(CLOCK_MONOTONIC) - wall_start;
        if (result != 0) {
            fprintf(stderr, "libsais failed at sample %zu with result %" PRId64 "\n", sample + 1, result);
            return 1;
        }
        check_guards(reference_allocation, n);
        check_guards(work_allocation, n);
        double comparison_time = 0;
        if (sample != 0) {
            const double comparison_start = seconds(CLOCK_MONOTONIC);
            if (memcmp(reference, work, n * sizeof(int64_t)) != 0) fail("Parallel/serial suffix array differs from serial reference");
            comparison_time = seconds(CLOCK_MONOTONIC) - comparison_start;
            exact_comparisons++;
        }
        printf("{\"type\":\"sample\",\"order\":%zu,\"api\":\"%s\",\"requestedThreads\":%d,"
               "\"teamProbeThreads\":%d,\"wallSeconds\":%.9f,\"processCpuSeconds\":%.9f,"
               "\"maxRssKiB\":%ld,\"comparison\":\"%s\",\"comparisonSeconds\":%.9f,\"result\":%" PRId64 "}\n",
               sample + 1, requested == 0 ? "libsais64" : "libsais64_omp", requested == 0 ? 1 : requested,
               team, wall_time, cpu_time, max_rss_kib(), sample == 0 ? "reference-created" : "memcmp-equal", comparison_time, result);
    }
    printf("{\"type\":\"complete\",\"samples\":%zu,\"exactComparisons\":%d,\"entriesComparedEach\":%zu}\n", count, exact_comparisons, n);
    free(work_allocation);
    free(reference_allocation);
    munmap((void *)input, n);
    return 0;
}
