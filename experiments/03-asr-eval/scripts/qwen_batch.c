/* Measure the desktop reprocessing case: a single recognizer handles a queue of local clips. */
#include "qwen_asr.h"
#include "qwen_asr_kernels.h"
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

static double now(void) {
    struct timespec time;
    clock_gettime(CLOCK_MONOTONIC, &time);
    return time.tv_sec + time.tv_nsec / 1e9;
}

int main(int argc, char **argv) {
    if (argc < 3) {
        fputs("usage: qwen-batch model-directory wav...\n", stderr);
        return 2;
    }
    qwen_verbose = 0;
    qwen_set_threads(4);
    double start = now();
    qwen_ctx_t *ctx = qwen_load(argv[1]);
    if (!ctx) return 1;
    double ready = now();
    for (int i = 2; i < argc; ++i) {
        char *text = qwen_transcribe(ctx, argv[i]);
        if (!text) return 1;
        free(text);
    }
    printf("clips=%d load_seconds=%.3f decode_seconds=%.3f\n", argc-2, ready-start, now()-ready);
    qwen_free(ctx);
    return 0;
}
