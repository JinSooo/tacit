#pragma once
#include <stdint.h>

#if defined(_WIN32)
#define TACIT_API __declspec(dllexport)
#else
#define TACIT_API __attribute__((visibility("default")))
#endif

#ifdef __cplusplus
extern "C" {
#endif

// One context per manual selection, used serially. Model paths are UTF-8 on both platforms.
TACIT_API void *tacit_whisper_open(const char *model_path_utf8);
// On success (0), both borrowed strings are valid until the next call or close.
// Input is one clip of mono 16 kHz float PCM. A silent clip can return empty text.
TACIT_API int tacit_whisper_transcribe(void *context, const float *samples, int32_t count,
                                      const char **text_utf8, const char **language);
TACIT_API void tacit_whisper_close(void *context);

#ifdef __cplusplus
}
#endif
