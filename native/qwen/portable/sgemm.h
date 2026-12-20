#pragma once

#include <stddef.h>
#include <string.h>

enum { CblasRowMajor, CblasNoTrans, CblasTrans };
enum { tile_rows = 4, tile_cols = 8, block_depth = 128 };

typedef struct {
    int transposed, m, n, k, lda, ldb, ldc;
    const float *a, *b;
    float *c;
} sgemm_task;

static inline int smaller(int a, int b) { return a < b ? a : b; }

// Reuse each packed B panel across A rows. The K blocks keep packing bounded
// even for the decoder's widest FFN, and the fixed vectors let Clang use SSE2,
// AVX2 or NEON from the same loop.
__attribute__((always_inline))
static inline void sgemm_tiles(int tid, int threads, const sgemm_task *t) {
    float packed[block_depth][tile_cols];
    for (int j = tid * tile_cols; j < t->n; j += threads * tile_cols) {
        int cols = smaller(tile_cols, t->n - j);
        for (int p = 0; p < t->k; p += block_depth) {
            int depth = smaller(block_depth, t->k - p);
            for (int k = 0; k < depth; ++k) {
                if (t->transposed) {
                    for (int x = 0; x < cols; ++x)
                        packed[k][x] = t->b[(size_t)(j + x) * t->ldb + p + k];
                } else {
                    memcpy(packed[k], t->b + (size_t)(p + k) * t->ldb + j, cols * sizeof(float));
                }
                for (int x = cols; x < tile_cols; ++x) packed[k][x] = 0;
            }
            for (int i = 0; i < t->m; i += tile_rows) {
                int rows = smaller(tile_rows, t->m - i);
                float sum[tile_rows][tile_cols] = {0};
                for (int r = 0; r < rows; ++r) {
                    if (p) memcpy(sum[r], t->c + (size_t)(i + r) * t->ldc + j, cols * sizeof(float));
                }
                const float *a[tile_rows];
                for (int r = 0; r < tile_rows; ++r)
                    a[r] = t->a + (size_t)(i + (r < rows ? r : 0)) * t->lda + p;
                for (int k = 0; k < depth; ++k) {
                    #pragma clang loop unroll(full)
                    for (int r = 0; r < tile_rows; ++r) {
                        #pragma clang loop unroll(full)
                        for (int x = 0; x < tile_cols; ++x) sum[r][x] += a[r][k] * packed[k][x];
                    }
                }
                for (int r = 0; r < rows; ++r)
                    memcpy(t->c + (size_t)(i + r) * t->ldc + j, sum[r], cols * sizeof(float));
            }
        }
    }
}

static void sgemm_baseline(int tid, int threads, void *arg) { sgemm_tiles(tid, threads, arg); }

#ifdef TACIT_QWEN_RUNTIME_AVX2
__attribute__((target("avx2,fma")))
static void sgemm_avx2(int tid, int threads, void *arg) { sgemm_tiles(tid, threads, arg); }
#endif

// This pinned upstream calls only row-major, unscaled, overwrite-only products.
static void cblas_sgemm(int order, int ta, int tb, int m, int n, int k,
    float alpha, const float *a, int lda, const float *b, int ldb, float beta, float *c, int ldc) {
    (void)order; (void)ta; (void)alpha; (void)beta;
    sgemm_task task = {tb == CblasTrans, m, n, k, lda, ldb, ldc, a, b, c};
    parallel_fn_t worker = sgemm_baseline;
#ifdef TACIT_QWEN_RUNTIME_AVX2
    if (tacit_qwen_use_avx2) worker = sgemm_avx2;
#endif
    if ((size_t)m * n * k >= 262144 && n >= tile_cols * 2) parallel_for(worker, &task);
    else worker(0, 1, &task);
}
