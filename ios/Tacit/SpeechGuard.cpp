#include "SpeechGuard.h"

// CED can throw from its C API. Unlike the desktop worker we cannot isolate
// it in a separate process. Map a C++ exception to the existing nil path.
const SherpaOnnxAudioTagging *TacitCreateAudioTagging(const SherpaOnnxAudioTaggingConfig *config) {
  try {
    return SherpaOnnxCreateAudioTagging(config);
  } catch (...) {
    return nullptr;
  }
}

const SherpaOnnxAudioEvent *const *TacitAudioTaggingCompute(
    const SherpaOnnxAudioTagging *tagger, const SherpaOnnxOfflineStream *stream, int32_t count) {
  try {
    return SherpaOnnxAudioTaggingCompute(tagger, stream, count);
  } catch (...) {
    return nullptr;
  }
}
