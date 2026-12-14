// Only the three row-major, unscaled, overwrite-only products used by qwen-asr.
#include <arm_neon.h>
#include <stdlib.h>
#include <string.h>

enum { CblasRowMajor, CblasNoTrans, CblasTrans };

static void cblas_sgemm(int order, int ta, int tb, int m, int n, int k,
    float alpha, const float *a, int lda, const float *b, int ldb, float beta, float *c, int ldc) {
    if (order != CblasRowMajor || ta != CblasNoTrans || alpha != 1 || beta != 0) abort();
    // Reuse a K × 8 panel across all input rows. The last tile can have fewer
    // than four rows or eight columns, especially in the convolution layers.
    #pragma omp parallel for schedule(static) num_threads(4) if(m*n > 8192)
    for (int j=0; j<n; j+=8) {
        const int width = n-j < 8 ? n-j : 8;
        float packed[8 * k];
        if (tb == CblasTrans) {
            for (int x=0; x<width; x++)
                for (int p=0; p<k; p++) packed[p*8+x] = b[(j+x)*ldb+p];
            for (int x=width; x<8; x++)
                for (int p=0; p<k; p++) packed[p*8+x] = 0;
        } else {
            for (int p=0; p<k; p++) {
                memset(packed+p*8, 0, 8*sizeof(float));
                memcpy(packed+p*8, b+p*ldb+j, width*sizeof(float));
            }
        }
        for (int i=0; i<m; i+=4) {
            float32x4_t lo[4] = {}, hi[4] = {};
            for (int p=0; p<k; ++p) {
                float32x4_t left=vld1q_f32(packed+p*8), right=vld1q_f32(packed+p*8+4);
                #pragma unroll
                for (int r=0; r<4; ++r) {
                    float scalar=a[(i+r<m ? i+r : i)*lda+p];
                    lo[r]=vfmaq_n_f32(lo[r],left,scalar);
                    hi[r]=vfmaq_n_f32(hi[r],right,scalar);
                }
            }
            for (int r=0; r<4 && i+r<m; ++r) {
                float row[8];
                vst1q_f32(row,lo[r]); vst1q_f32(row+4,hi[r]);
                memcpy(c+(i+r)*ldc+j,row,width*sizeof(float));
            }
        }
    }
}
