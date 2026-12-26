// In-memory FLAC for Tacit's authenticated mono, signed 16-bit LE recordings.
// Nothing crosses JNI in a direct buffer and no plaintext temporary file is used.
#include <jni.h>
#include <FLAC/stream_encoder.h>
#include <FLAC/stream_decoder.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

enum { RATE = 16000, MAX_BYTES = 31 * RATE * 2, CHUNK = 4096 };

typedef struct {
    uint8_t *data;
    size_t limit, cursor, length;
} Output;

static FLAC__StreamEncoderWriteStatus write_bytes(const FLAC__StreamEncoder *enc, const FLAC__byte *src,
        size_t count, uint32_t samples, uint32_t frame, void *ctx) {
    (void)enc; (void)samples; (void)frame;
    Output *out = ctx;
    if (count > out->limit - out->cursor) return FLAC__STREAM_ENCODER_WRITE_STATUS_FATAL_ERROR;
    memcpy(out->data + out->cursor, src, count);
    out->cursor += count;
    if (out->cursor > out->length) out->length = out->cursor;
    return FLAC__STREAM_ENCODER_WRITE_STATUS_OK;
}

static FLAC__StreamEncoderSeekStatus seek_bytes(const FLAC__StreamEncoder *enc, FLAC__uint64 pos, void *ctx) {
    (void)enc;
    Output *out = ctx;
    if (pos > out->length) return FLAC__STREAM_ENCODER_SEEK_STATUS_ERROR;
    out->cursor = pos;
    return FLAC__STREAM_ENCODER_SEEK_STATUS_OK;
}

static FLAC__StreamEncoderTellStatus tell_bytes(const FLAC__StreamEncoder *enc, FLAC__uint64 *pos, void *ctx) {
    (void)enc;
    *pos = ((Output *)ctx)->cursor;
    return FLAC__STREAM_ENCODER_TELL_STATUS_OK;
}

static jbyteArray copy_result(JNIEnv *env, const uint8_t *data, size_t size) {
    jbyteArray result = (*env)->NewByteArray(env, (jsize)size);
    if (result) (*env)->SetByteArrayRegion(env, result, 0, (jsize)size, (const jbyte *)data);
    return result;
}

static void wipe(void *data, size_t n) {
    volatile uint8_t *p = data;
    while (n--) *p++ = 0;
}

JNIEXPORT jbyteArray JNICALL Java_top_jinso_tacit_audio_PackedPcm_encode(
        JNIEnv *env, jobject self, jbyteArray pcm) {
    (void)self;
    jsize size = (*env)->GetArrayLength(env, pcm);
    if (size < 4096 || size > MAX_BYTES || (size & 1)) return NULL;
    FLAC__StreamEncoder *enc = FLAC__stream_encoder_new();
    if (!enc) return NULL;
    Output out = { .data = malloc(size), .limit = (size_t)size };
    jbyteArray result = NULL;
    uint8_t bytes[2 * CHUNK];
    FLAC__int32 samples[CHUNK];
    if (!out.data || !FLAC__stream_encoder_set_channels(enc, 1) ||
        !FLAC__stream_encoder_set_bits_per_sample(enc, 16) ||
        !FLAC__stream_encoder_set_sample_rate(enc, RATE) ||
        !FLAC__stream_encoder_set_compression_level(enc, 5) ||
        // Evaluate the residual instead of estimating it from the waveform. This
        // particularly helps quiet, repeating signals with occasional large jumps.
        !FLAC__stream_encoder_set_max_residual_partition_order(enc, 8) ||
        !FLAC__stream_encoder_set_do_exhaustive_model_search(enc, true) ||
        !FLAC__stream_encoder_set_total_samples_estimate(enc, size / 2) ||
        FLAC__stream_encoder_init_stream(enc, write_bytes, seek_bytes, tell_bytes, NULL, &out)
            != FLAC__STREAM_ENCODER_INIT_STATUS_OK) goto done;
    for (int pos = 0; pos < size;) {
        int n = size - pos < 2 * CHUNK ? size - pos : 2 * CHUNK;
        (*env)->GetByteArrayRegion(env, pcm, pos, n, (jbyte *)bytes);
        if ((*env)->ExceptionCheck(env)) goto done;
        for (int i = 0; i < n / 2; i++)
            samples[i] = (int16_t)(bytes[2*i] | ((uint16_t)bytes[2*i+1] << 8));
        if (!FLAC__stream_encoder_process_interleaved(enc, samples, n / 2)) goto done;
        pos += n;
    }
    if (FLAC__stream_encoder_finish(enc) && out.length < out.limit)
        result = copy_result(env, out.data, out.length);
done:
    FLAC__stream_encoder_delete(enc);
    wipe(bytes, sizeof(bytes));
    wipe(samples, sizeof(samples));
    if (out.data) { wipe(out.data, out.length); free(out.data); }
    return result;
}

typedef struct {
    const uint8_t *src;
    size_t remaining;
    uint8_t *dst;
    size_t expected, used;
    int error;
} Decode;

static FLAC__StreamDecoderReadStatus read_bytes(const FLAC__StreamDecoder *dec, FLAC__byte *buf,
        size_t *count, void *ctx) {
    (void)dec;
    Decode *d = ctx;
    if (d->error || !*count) return FLAC__STREAM_DECODER_READ_STATUS_ABORT;
    if (*count > d->remaining) *count = d->remaining;
    if (!*count) return FLAC__STREAM_DECODER_READ_STATUS_END_OF_STREAM;
    memcpy(buf, d->src, *count);
    d->src += *count;
    d->remaining -= *count;
    return FLAC__STREAM_DECODER_READ_STATUS_CONTINUE;
}

static FLAC__StreamDecoderWriteStatus write_pcm(const FLAC__StreamDecoder *dec, const FLAC__Frame *frame,
        const FLAC__int32 *const samples[], void *ctx) {
    (void)dec;
    Decode *d = ctx;
    const FLAC__FrameHeader *h = &frame->header;
    if (d->error || h->channels != 1 || h->bits_per_sample != 16 || h->sample_rate != RATE ||
        h->blocksize > (d->expected - d->used) / 2) return FLAC__STREAM_DECODER_WRITE_STATUS_ABORT;
    for (uint32_t i = 0; i < h->blocksize; i++) {
        uint16_t sample = (uint16_t)samples[0][i];
        d->dst[d->used++] = (uint8_t)sample;
        d->dst[d->used++] = (uint8_t)(sample >> 8);
    }
    return FLAC__STREAM_DECODER_WRITE_STATUS_CONTINUE;
}

static void on_error(const FLAC__StreamDecoder *dec, FLAC__StreamDecoderErrorStatus status, void *ctx) {
    (void)dec; (void)status;
    ((Decode *)ctx)->error = 1;
}

JNIEXPORT jbyteArray JNICALL Java_top_jinso_tacit_audio_PackedPcm_decode(
        JNIEnv *env, jobject self, jbyteArray stream) {
    (void)self;
    jsize size = (*env)->GetArrayLength(env, stream);
    if (size < 42 || size >= MAX_BYTES) return NULL;
    jbyte *src = (*env)->GetByteArrayElements(env, stream, NULL);
    if (!src) return NULL;
    jbyteArray result = NULL;
    Decode d = { .src = (const uint8_t *)src, .remaining = (size_t)size };
    FLAC__StreamDecoder *dec = FLAC__stream_decoder_new();
    if (!dec || memcmp(src, "fLaC", 4) != 0 ||
        !FLAC__stream_decoder_set_md5_checking(dec, true) ||
        FLAC__stream_decoder_init_stream(dec, read_bytes, NULL, NULL, NULL, NULL, write_pcm, NULL, on_error, &d)
            != FLAC__STREAM_DECODER_INIT_STATUS_OK ||
        !FLAC__stream_decoder_process_until_end_of_metadata(dec) || d.error) goto done;
    FLAC__uint64 frames = FLAC__stream_decoder_get_total_samples(dec);
    if (frames < 2048 || frames > MAX_BYTES / 2 || frames * 2 <= (size_t)size) goto done;
    d.expected = (size_t)frames * 2;
    d.dst = malloc(d.expected);
    if (!d.dst || !FLAC__stream_decoder_process_until_end_of_stream(dec) ||
        d.remaining || d.error || d.used != d.expected || !FLAC__stream_decoder_finish(dec)) goto done;
    result = copy_result(env, d.dst, d.used);
done:
    if (dec) FLAC__stream_decoder_delete(dec);
    if (d.dst) { wipe(d.dst, d.used); free(d.dst); }
    (*env)->ReleaseByteArrayElements(env, stream, src, JNI_ABORT);
    return result;
}
