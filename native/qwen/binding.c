// The worker owns one decoder and calls it serially. No PCM or prompt files.
#include "qwen_asr.h"
#include "qwen_asr_kernels.h"
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#include "compat.h"
#define PUBLIC __declspec(dllexport)
int tacit_qwen_use_avx2;
#else
#define PUBLIC __attribute__((visibility("default")))
#endif

PUBLIC qwen_ctx_t *tacit_qwen_open(const char *directory, const char *prompt) {
    qwen_verbose = 0;
#ifdef _WIN32
    if (!directory || !prompt || strlen(directory) >= sizeof(((qwen_ctx_t *)0)->model_dir)) return NULL;
    tacit_qwen_use_avx2 = tacit_qwen_has_avx2();
    int threads = qwen_get_num_cpus() / 2;
    qwen_set_threads(threads < 4 ? threads : 4);
#else
    qwen_set_threads(4);
#endif
    qwen_ctx_t *ctx = qwen_load(directory);
    if (ctx && qwen_set_prompt(ctx, prompt) != 0) {
        qwen_free(ctx);
        ctx = NULL;
    }
    if (!ctx) qwen_set_threads(1);
    return ctx;
}

// Keep the model resident, but never carry a hint into an unrelated utterance.
PUBLIC int tacit_qwen_set_prompt(qwen_ctx_t *ctx, const char *prompt) {
    if (!ctx || !prompt) return -1;
    if (strcmp(ctx->prompt ? ctx->prompt : "", prompt) == 0) return 0;
    return qwen_set_prompt(ctx, prompt);
}

PUBLIC char *tacit_qwen_decode(qwen_ctx_t *ctx, const float *pcm, int count) {
    if (!ctx || !pcm || count <= 0 || count > 30 * 16000) return NULL;
    return qwen_transcribe_audio(ctx, pcm, count);
}

PUBLIC void tacit_qwen_close(qwen_ctx_t *ctx) {
    qwen_free(ctx);
    qwen_set_threads(1); // join native workers before Swift unloads the library
}

#ifdef _WIN32
// The DLL owns its static CRT heap. Release strings in the allocator that made them.
PUBLIC void tacit_qwen_free_text(char *text) {
    free(text);
}
#endif

#ifdef __ANDROID__
#include <jni.h>

JNIEXPORT jlong JNICALL Java_top_jinso_tacit_audio_Qwen_open(
    JNIEnv *env, jobject self, jstring directory, jstring prompt) {
    const char *path = (*env)->GetStringUTFChars(env, directory, NULL);
    if (!path) return 0;
    const char *terms = (*env)->GetStringUTFChars(env, prompt, NULL);
    qwen_ctx_t *ctx = terms ? tacit_qwen_open(path, terms) : NULL;
    if (terms) (*env)->ReleaseStringUTFChars(env, prompt, terms);
    (*env)->ReleaseStringUTFChars(env, directory, path);
    return (jlong)ctx;
}

JNIEXPORT jbyteArray JNICALL Java_top_jinso_tacit_audio_Qwen_decode(
    JNIEnv *env, jobject self, jlong handle, jfloatArray samples, jstring prompt) {
    const char *terms = (*env)->GetStringUTFChars(env, prompt, NULL);
    if (!terms) return NULL;
    int status = tacit_qwen_set_prompt((qwen_ctx_t *)handle, terms);
    (*env)->ReleaseStringUTFChars(env, prompt, terms);
    if (status != 0) return NULL;
    jsize n = (*env)->GetArrayLength(env, samples);
    jfloat *pcm = (*env)->GetFloatArrayElements(env, samples, NULL);
    if (!pcm) return NULL;
    char *text = tacit_qwen_decode((qwen_ctx_t *)handle, pcm, n);
    (*env)->ReleaseFloatArrayElements(env, samples, pcm, JNI_ABORT);
    if (!text) return NULL;
    // The decoder returns UTF-8, not JNI's modified UTF-8.
    jsize bytes = (jsize)strlen(text);
    jbyteArray result = (*env)->NewByteArray(env, bytes);
    if (result) (*env)->SetByteArrayRegion(env, result, 0, bytes, (jbyte *)text);
    free(text);
    return result;
}

JNIEXPORT void JNICALL Java_top_jinso_tacit_audio_Qwen_close(JNIEnv *env, jobject self, jlong handle) {
    tacit_qwen_close((qwen_ctx_t *)handle);
}
#endif
