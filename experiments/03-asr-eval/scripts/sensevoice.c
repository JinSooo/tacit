/* Isolate the Mac worker's ASR settings from VAD, speaker identification and uploads. */
#include <sherpa-onnx/c-api/c-api.h>
#include <stdio.h>

int main(int argc, char **argv) {
    if (argc != 4) {
        fputs("usage: sensevoice model.int8.onnx tokens.txt clip.wav\n", stderr);
        return 2;
    }
    SherpaOnnxOfflineRecognizerConfig cfg = {0};
    cfg.feat_config.sample_rate = 16000;
    cfg.feat_config.feature_dim = 80;
    cfg.model_config.sense_voice.model = argv[1];
    cfg.model_config.sense_voice.language = "auto";
    cfg.model_config.sense_voice.use_itn = 1;
    cfg.model_config.tokens = argv[2];
    cfg.model_config.num_threads = 4;
    cfg.model_config.provider = "cpu";
    cfg.decoding_method = "greedy_search";
    const SherpaOnnxWave *wav = SherpaOnnxReadWave(argv[3]);
    if (!wav || wav->num_samples <= 0 || wav->sample_rate != 16000) return 1;
    const SherpaOnnxOfflineRecognizer *asr = SherpaOnnxCreateOfflineRecognizer(&cfg);
    if (!asr) return 1;
    const SherpaOnnxOfflineStream *stream = SherpaOnnxCreateOfflineStream(asr);
    if (!stream) return 1;
    SherpaOnnxAcceptWaveformOffline(stream, wav->sample_rate, wav->samples, wav->num_samples);
    SherpaOnnxDecodeOfflineStream(asr, stream);
    const SherpaOnnxOfflineRecognizerResult *result = SherpaOnnxGetOfflineStreamResult(stream);
    if (!result) return 1;
    puts(result->text);
    SherpaOnnxDestroyOfflineRecognizerResult(result);
    SherpaOnnxDestroyOfflineStream(stream);
    SherpaOnnxDestroyOfflineRecognizer(asr);
    SherpaOnnxFreeWave(wav);
    return 0;
}
