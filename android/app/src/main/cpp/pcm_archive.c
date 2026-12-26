// Lossless archive of one authenticated 16 kHz mono block. The encoder and
// decoder update identical integer state from *reconstructed* samples only.
// No training data, floating point, file access or state shared across clips.
#include <jni.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

enum { MIN_SAMPLES = 2048, MAX_SAMPLES = 31 * 16000, ORDER = 18, SCALE = 8192,
       BOUND = 131071, CONTEXTS = 34, SYMBOLS = 60, PREFIX = 4, TAIL = 5 };
_Static_assert((-1 >> 1) == -1, "Predictor requires arithmetic right shift");

static void wipe(void *data, size_t n) {
    volatile uint8_t *p = data;
    while (n--) *p++ = 0;
}

// Map a difference back into the signed 16-bit interval, including jumps
// from INT16_MIN to INT16_MAX. Avoid narrowing an out-of-range signed value.
static int sample(int x) { return (int)((unsigned)(x + 32768) & 65535u) - 32768; }
static int limit(int x) { return x < -BOUND ? -BOUND : x > BOUND ? BOUND : x; }
static int weighted(int w, int x) { return (w * x + SCALE / 2) >> 13; }

typedef struct {
    int back[ORDER], weight[ORDER], contribution[ORDER], prediction;
    int64_t energy[ORDER], correlation[ORDER];
} Predictor;

// Adaptive lattice filter. Estimate each reflection coefficient from the
// forward and backward errors with a decay of 127/128. Two fractional bits
// in the errors, 13 in the weights. With both inputs clamped to 17 magnitude
// bits, even the scaled running correlation is below 2^56.
static void learn(Predictor *p, int x, unsigned frame) {
    int forward = x * 4, back = forward, sum = 0;
    for (int j = 0; j < ORDER; ++j) {
        int v = p->back[j], t = limit(forward);
        int64_t m = p->energy[j], c = p->correlation[j];
        m += (int64_t)v * v + (int64_t)t * t - (m >> 7);
        c += 2LL * t * v - (c >> 7);
        p->energy[j] = m;
        p->correlation[j] = c;
        p->back[j] = back;
        back = limit(v - weighted(p->weight[j], t));
        forward -= p->contribution[j];
        if ((frame & 3) == 3) {
            int w = (int)(c * SCALE / (m + 512));
            p->weight[j] = w < -SCALE ? -SCALE : w > SCALE ? SCALE : w;
        }
        p->contribution[j] = weighted(p->weight[j], p->back[j]);
        sum += p->contribution[j];
    }
    p->prediction = limit(sum + 2) >> 2;
}

typedef struct {
    uint8_t *next, *end;
    unsigned pending;
    uint8_t cache;
    uint32_t range, code;
    uint64_t low;
} Range;

// Delay a run of 0xff bytes until the carry into its preceding byte is known.
static bool emit(Range *s) {
    uint32_t lo = (uint32_t)s->low, carry = (uint32_t)(s->low >> 32);
    if (lo < 0xff000000u || carry) {
        if (s->pending > (size_t)(s->end - s->next)) return false;
        *s->next++ = (uint8_t)(s->cache + carry);
        memset(s->next, (uint8_t)(255 + carry), s->pending - 1);
        s->next += s->pending - 1;
        s->cache = (uint8_t)(lo >> 24);
        s->pending = 0;
    }
    ++s->pending;
    s->low = lo << 8;
    return true;
}

static bool narrow(Range *s, bool reading, uint32_t unit, unsigned start, unsigned count) {
    if (reading) s->code -= unit * start;
    else s->low += unit * start;
    s->range = unit * count;
    // At symbol boundaries range >= 2^24 and all totals are <= 2^14.
    while (s->range < (1u << 24)) {
        s->range <<= 8;
        if (reading) {
            if (s->next == s->end) return false;
            s->code = (s->code << 8) | *s->next++;
        } else if (!emit(s)) return false;
    }
    return true;
}

static unsigned width(unsigned x) { return x ? 32u - __builtin_clz(x) : 0; }

typedef struct {
    Predictor predictor;
    uint16_t counts[CONTEXTS][SYMBOLS], totals[CONTEXTS];
    Range stream;
} Model;

// One adaptive histogram per half-octave of recent prediction error. Code
// the bit length and high bits together, then the remaining bits uniformly.
static bool residual(Model *model, bool reading, unsigned context, unsigned *value) {
    uint16_t *row = model->counts[context], *total = &model->totals[context];
    Range *s = &model->stream;
    unsigned sym = 0, start = 0, unit = s->range / *total;
    if (reading) {
        unsigned pos = s->code / unit;
        if (pos >= *total) return false;
        while (start + row[sym] <= pos) start += row[sym++];
    } else {
        unsigned b = width(*value);
        sym = b < 3 ? *value : 4 * (b - 3) + (*value >> (b - 3));
        for (unsigned j = 0; j < sym; ++j) start += row[j];
    }
    if (!narrow(s, reading, unit, start, row[sym])) return false;
    row[sym] += 4;
    *total += 4;
    if (*total >= 16384) {
        *total = 0;
        for (unsigned j = 0; j < SYMBOLS; ++j) {
            row[j] = (row[j] + 1) >> 1;
            *total += row[j];
        }
    }
    if (sym < 8) {
        *value = sym;
        return true;
    }
    unsigned bits = (sym >> 2) - 1; // 1..13
    unit = s->range >> bits;
    unsigned low = reading ? s->code / unit : *value & ((1u << bits) - 1);
    if (low >= (1u << bits) || !narrow(s, reading, unit, low, 1)) return false;
    if (reading) *value = ((4 + (sym & 3)) << bits) | low;
    return true;
}

// The four-byte sample count is inside the authenticated envelope. On read,
// require exact consumption, including the canonical final range value.
static size_t process(Model *model, bool reading, uint8_t *data, size_t capacity, uint8_t *pcm, unsigned n) {
    for (int i = 0; i < CONTEXTS; ++i) {
        model->totals[i] = SYMBOLS;
        for (int j = 0; j < SYMBOLS; ++j) model->counts[i][j] = 1;
    }
    Range *s = &model->stream;
    *s = (Range){ .next = data + PREFIX, .end = data + capacity, .pending = 1, .range = UINT32_MAX };
    if (reading) {
        if (*s->next != 0) return 0;
        for (int j = 0; j < TAIL; ++j) s->code = (s->code << 8) | *s->next++;
    } else {
        for (int j = 0; j < PREFIX; ++j) data[j] = (uint8_t)(n >> (j * 8));
    }
    unsigned level = 32 * 16;
    Predictor *p = &model->predictor;
    for (unsigned i = 0; i < n; ++i) {
        unsigned mean = level >> 4, log = width(mean);
        unsigned ctx = log * 2 + (log >= 2 && mean >= (3u << (log - 2)));
        unsigned u = 0;
        int x = 0;
        if (!reading) {
            x = sample(pcm[2*i] + 256 * pcm[2*i+1]);
            int r = sample(x - p->prediction);
            u = (unsigned)(r < 0 ? -2*r - 1 : 2*r);
        }
        if (!residual(model, reading, ctx, &u)) return 0;
        if (reading) {
            int r = u & 1 ? -(int)(u + 1) / 2 : (int)u / 2;
            x = sample(p->prediction + r);
            pcm[2*i] = (uint8_t)x;
            pcm[2*i+1] = (uint8_t)((uint16_t)x >> 8);
        }
        level = level - mean + ((u + 1) >> 1);
        learn(p, x, i);
    }
    if (reading) return s->next == s->end && !s->code ? n * 2 : 0;
    for (int i = 0; i < TAIL; ++i) if (!emit(s)) return 0;
    return (size_t)(s->next - data);
}

// The limit on encode is the smaller candidate's size. Abandon the pass as
// soon as it can't win. Never allocate a decoded buffer from an unchecked size.
JNIEXPORT jbyteArray JNICALL Java_top_jinso_tacit_audio_PackedPcm_archive(
        JNIEnv *env, jobject self, jbyteArray input, jint limitBytes, jboolean reading) {
    (void)self;
    jsize size = (*env)->GetArrayLength(env, input);
    if (size < PREFIX + TAIL || size > MAX_SAMPLES * 2) return NULL;
    unsigned n;
    if (reading) {
        uint8_t header[PREFIX];
        (*env)->GetByteArrayRegion(env, input, 0, PREFIX, (jbyte *)header);
        if ((*env)->ExceptionCheck(env)) return NULL;
        n = header[0] | (header[1] << 8) | (header[2] << 16) | ((uint32_t)header[3] << 24);
        if (n < MIN_SAMPLES || n > MAX_SAMPLES || n*2 <= (unsigned)size) return NULL;
        limitBytes = (jint)(n*2);
    } else {
        if ((size & 1) || size < MIN_SAMPLES*2 || limitBytes < PREFIX + TAIL || limitBytes >= size) return NULL;
        n = (unsigned)size / 2;
    }
    uint8_t *out = malloc((size_t)limitBytes);
    if (!out) return NULL;
    jbyte *in = (*env)->GetByteArrayElements(env, input, NULL);
    if (!in) { free(out); return NULL; }
    Model model = {0};
    size_t used = reading ? process(&model, true, (uint8_t *)in, size, out, n)
                          : process(&model, false, out, limitBytes, (uint8_t *)in, n);
    wipe(&model, sizeof(model));
    (*env)->ReleaseByteArrayElements(env, input, in, JNI_ABORT);
    jbyteArray result = used ? (*env)->NewByteArray(env, (jsize)used) : NULL;
    if (result) (*env)->SetByteArrayRegion(env, result, 0, (jsize)used, (jbyte *)out);
    wipe(out, (size_t)limitBytes);
    free(out);
    return result;
}
