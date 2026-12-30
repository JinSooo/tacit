#ifndef TACIT_WHISPER_Q5_DOT_H
#define TACIT_WHISPER_Q5_DOT_H

#include <emmintrin.h>
#include <stdint.h>
#include <string.h>

// Windows x64 guarantees SSE2. Keep the 32 integer products in the same
// block so ggml can still scale and accumulate each block in its original order.
static inline __m128i tacit_q5_half(__m128i low, __m128i high, const int8_t *samples) {
    const __m128i bits = _mm_set_epi8(-128,64,32,16,8,4,2,1, -128,64,32,16,8,4,2,1);
    const __m128i zero = _mm_setzero_si128();
    // Q5_0 stores value + 16; a clear fifth bit means a negative value.
    const __m128i negative = _mm_cmpeq_epi8(_mm_and_si128(high, bits), zero);
    const __m128i x = _mm_or_si128(low, _mm_and_si128(negative, _mm_set1_epi8(-16)));
    __m128i y;
    memcpy(&y, samples, sizeof(y));
    const __m128i sign = _mm_cmpgt_epi8(zero, y);
    return _mm_add_epi32(
        _mm_madd_epi16(_mm_unpacklo_epi8(x, negative), _mm_unpacklo_epi8(y, sign)),
        _mm_madd_epi16(_mm_unpackhi_epi8(x, negative), _mm_unpackhi_epi8(y, sign)));
}

static inline int tacit_q5_dot(const uint8_t *packed, const uint8_t *high, const int8_t *samples) {
    __m128i weights;
    int32_t flags;
    memcpy(&weights, packed, sizeof(weights));
    memcpy(&flags, high, sizeof(flags));
    // Replicate each byte of fifth bits across the eight weights it describes.
    __m128i h = _mm_cvtsi32_si128(flags);
    h = _mm_unpacklo_epi8(h, h);
    h = _mm_unpacklo_epi16(h, h);
    const __m128i mask = _mm_set1_epi8(15);
    const __m128i a = tacit_q5_half(_mm_and_si128(weights, mask), _mm_unpacklo_epi32(h, h), samples);
    const __m128i b = tacit_q5_half(_mm_and_si128(_mm_srli_epi16(weights, 4), mask),
                                     _mm_unpackhi_epi32(h, h), samples + 16);
    __m128i sum = _mm_add_epi32(a, b);
    sum = _mm_add_epi32(sum, _mm_srli_si128(sum, 8));
    sum = _mm_add_epi32(sum, _mm_srli_si128(sum, 4));
    return _mm_cvtsi128_si32(sum);
}
#endif
