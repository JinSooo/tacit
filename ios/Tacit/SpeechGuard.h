#ifndef TACIT_SPEECH_GUARD_H
#define TACIT_SPEECH_GUARD_H
#include <SherpaOnnxC/sherpa-onnx/c-api/c-api.h>

#ifdef __cplusplus
extern "C" {
#endif

const SherpaOnnxAudioTagging *TacitCreateAudioTagging(const SherpaOnnxAudioTaggingConfig *config);
const SherpaOnnxAudioEvent *const *TacitAudioTaggingCompute(
    const SherpaOnnxAudioTagging *tagger, const SherpaOnnxOfflineStream *stream, int32_t count);

#ifdef __cplusplus
}
#endif
#endif
