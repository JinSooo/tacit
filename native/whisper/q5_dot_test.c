#include "q5_dot.h"
#include "quants.h"
#include "ggml-cpu.h"
#include <stdio.h>

// Independent signed representation. Encode it into the two Q5_0 planes,
// then compare the result with an ordinary signed dot product.
static int check(const int8_t *weights, const int8_t *samples) {
    uint8_t low[16] = {0}, high[4] = {0};
    int expected = 0;
    for (int i = 0; i < 32; ++i) {
        const unsigned w = weights[i] + 16;
        low[i % 16] |= (uint8_t)((w & 15) << (i < 16 ? 0 : 4));
        high[i / 8] |= (uint8_t)((w >> 4) << (i % 8));
        expected += weights[i] * samples[i];
    }
    const int actual = tacit_q5_dot(low, high, samples);
    if (actual == expected) return 1;
    fprintf(stderr, "Q5 dot: expected %d, got %d\n", expected, actual);
    return 0;
}

// The production dispatch and the pinned reference must return identical
// float bits even for long inputs with varying FP16 scales.
static int check_rows(void) {
    block_q5_0 x[160];
    block_q8_0 y[160];
    uint32_t seed = 7;
    ggml_cpu_init();
    for (int row = 0; row < 4096; ++row) {
        const int blocks = (row % 3 == 0) ? 40 : ((row % 3 == 1) ? 160 : 1 + row % 160);
        for (int j = 0; j < blocks; ++j) {
            seed = seed * 1664525u + 1013904223u;
            x[j].d = ggml_fp32_to_fp16(((int)(seed >> 21) - 1024) * 0.0001f);
            y[j].d = ggml_fp32_to_fp16((seed & 1023) * 0.001f);
            for (int i = 0; i < 32; ++i) {
                seed = seed * 1664525u + 1013904223u;
                if (i < 16) x[j].qs[i] = (uint8_t)(seed >> 16);
                if (i < 4) x[j].qh[i] = (uint8_t)(seed >> 8);
                y[j].qs[i] = (int8_t)((int)(seed >> 24) - 128);
            }
        }
        float ref = 0, actual = 0;
        ggml_vec_dot_q5_0_q8_0_generic(blocks*32, &ref, 0, x, 0, y, 0, 1);
        ggml_vec_dot_q5_0_q8_0(blocks*32, &actual, 0, x, 0, y, 0, 1);
        if (memcmp(&ref, &actual, sizeof(ref))) {
            fprintf(stderr, "Q5 row %d: expected %.9g, got %.9g\n", row, ref, actual);
            return 0;
        }
    }
    puts("Q5 dot: 4096 reference rows passed");
    return 1;
}

int main(void) {
    int8_t weights[32] = {0}, data[47] = {0};
    for (int lane = 0; lane < 32; ++lane) {
        for (int x = -16; x <= 15; ++x) {
            weights[lane] = (int8_t)x;
            for (int y = -128; y <= 127; ++y) {
                data[lane] = (int8_t)y;
                if (!check(weights, data)) return 1;
            }
        }
        weights[lane] = data[lane] = 0;
    }
    // Exercise the largest positive and negative sums, mixed signs and unaligned loads.
    memset(weights, -16, 32);
    memset(data, -128, 32);
    if (!check(weights, data)) return 1;
    memset(data, 127, 32);
    if (!check(weights, data)) return 1;
    uint32_t seed = 42;
    for (int n = 0; n < 65536; ++n) {
        int8_t *samples = data + n % 16;
        for (int i = 0; i < 32; ++i) {
            seed = seed * 1664525u + 1013904223u;
            weights[i] = (int8_t)((int)(seed >> 27) - 16);
            samples[i] = (int8_t)((int)((seed >> 13) & 255) - 128);
        }
        if (!check(weights, samples)) return 1;
    }
    puts("Q5 dot: 327682 blocks passed");
    return check_rows() ? 0 : 1;
}
