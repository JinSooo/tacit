// Run with the vendored macOS v2.0.1 C library and two synthetic 16 kHz mono WAVs.
#include <mach/mach.h>
#include <sherpa-onnx/c-api/c-api.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <time.h>

static double now_ms(void) {
  return (double)clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1e6;
}

static void memory(void) {
  mach_task_basic_info_data_t info;
  mach_msg_type_number_t count = MACH_TASK_BASIC_INFO_COUNT;
  struct rusage usage;
  if (task_info(mach_task_self(), MACH_TASK_BASIC_INFO, (task_info_t)&info, &count) != KERN_SUCCESS ||
      getrusage(RUSAGE_SELF, &usage) != 0) {
    fputs("Could not measure RSS\n", stderr);
    exit(EXIT_FAILURE);
  }
  // macOS reports ru_maxrss in bytes. The peak is cumulative for the process.
  printf(" rss_bytes=%llu peak_rss_bytes=%ld\n",
         (unsigned long long)info.resident_size, usage.ru_maxrss);
}

static void set_language(const SherpaOnnxOfflineRecognizer *asr,
                         SherpaOnnxOfflineRecognizerConfig config, const char *language) {
  config.model_config.sense_voice.language = language;
  double start = now_ms();
  SherpaOnnxOfflineRecognizerSetConfig(asr, &config);
  printf("set_config=%s recognizer=%p elapsed_ms=%.3f", language, (const void *)asr, now_ms() - start);
  memory();
}

static const SherpaOnnxOfflineRecognizerResult *decode(
    const SherpaOnnxOfflineRecognizer *asr, const SherpaOnnxWave *wave,
    const SherpaOnnxOfflineStream *stream, const char *phase, const char *stream_language) {
  double start = now_ms();
  if (!stream) stream = SherpaOnnxCreateOfflineStream(asr);
  if (!stream) exit(EXIT_FAILURE);
  if (stream_language) SherpaOnnxOfflineStreamSetOption(stream, "language", stream_language);
  SherpaOnnxAcceptWaveformOffline(stream, wave->sample_rate, wave->samples, wave->num_samples);
  SherpaOnnxDecodeOfflineStream(asr, stream);
  const SherpaOnnxOfflineRecognizerResult *result = SherpaOnnxGetOfflineStreamResult(stream);
  if (!result || !result->text || !result->lang || !*result->text || !*result->lang) {
    fprintf(stderr, "%s: expected text and language\n", phase);
    exit(EXIT_FAILURE);
  }
  printf("phase=%s audio_ms=%.2f elapsed_ms=%.3f lang=%s tokens=%d text=%s",
         phase, wave->num_samples * 1000.0 / wave->sample_rate, now_ms() - start,
         result->lang, result->count, result->text);
  memory();
  SherpaOnnxDestroyOfflineStream(stream);
  return result;
}

static int same_text(const SherpaOnnxOfflineRecognizerResult *a,
                     const SherpaOnnxOfflineRecognizerResult *b) {
  return strcmp(a->lang, b->lang) == 0 && strcmp(a->text, b->text) == 0;
}

static int same_alignment(const SherpaOnnxOfflineRecognizerResult *a,
                          const SherpaOnnxOfflineRecognizerResult *b) {
  return a->count == b->count && a->timestamps && b->timestamps &&
      memcmp(a->timestamps, b->timestamps, (size_t)a->count * sizeof(float)) == 0;
}

int main(int argc, char *argv[]) {
  int cold_zh = argc == 6 && strcmp(argv[5], "--cold-zh") == 0;
  if (argc != 5 && !cold_zh) {
    fprintf(stderr, "Usage: %s MODEL TOKENS ZH_WAV JA_WAV [--cold-zh]\n", argv[0]);
    return EXIT_FAILURE;
  }
  const SherpaOnnxWave *zh = SherpaOnnxReadWave(argv[3]);
  const SherpaOnnxWave *ja = SherpaOnnxReadWave(argv[4]);
  if (!zh || !ja || zh->sample_rate != 16000 || ja->sample_rate != 16000) {
    fputs("Expected two valid 16 kHz mono WAVs\n", stderr);
    return EXIT_FAILURE;
  }

  SherpaOnnxOfflineRecognizerConfig config = {0};
  config.feat_config.sample_rate = 16000;
  config.feat_config.feature_dim = 80;
  config.model_config.sense_voice.model = argv[1];
  config.model_config.sense_voice.language = cold_zh ? "zh" : "auto";
  config.model_config.sense_voice.use_itn = 1;
  config.model_config.tokens = argv[2];
  config.model_config.num_threads = 4;
  config.model_config.provider = "cpu";
  config.decoding_method = "greedy_search";

  printf("sherpa_onnx=%s phase=before_load", SherpaOnnxGetVersionStr());
  memory();
  double start = now_ms();
  const SherpaOnnxOfflineRecognizer *asr = SherpaOnnxCreateOfflineRecognizer(&config);
  if (!asr) return EXIT_FAILURE;
  printf("phase=loaded recognizer=%p elapsed_ms=%.3f", (const void *)asr, now_ms() - start);
  memory();
  if (cold_zh) {
    SherpaOnnxDestroyOfflineRecognizerResult(decode(asr, ja, NULL, "cold_config_zh_on_ja", NULL));
    SherpaOnnxDestroyOfflineRecognizer(asr);
    SherpaOnnxFreeWave(zh);
    SherpaOnnxFreeWave(ja);
    return EXIT_SUCCESS;
  }

  const SherpaOnnxOfflineRecognizerResult *auto_zh = decode(asr, zh, NULL, "auto_zh", NULL);
  const SherpaOnnxOfflineRecognizerResult *auto_ja = decode(asr, ja, NULL, "auto_ja", NULL);
  const SherpaOnnxOfflineRecognizerResult *stream_ja = decode(asr, ja, NULL, "stream_option_zh_on_ja", "zh");

  // The CPU constructor adjusts the internal feature config. Keep two control streams
  // made before SetConfig to detect changes to new streams after its full-config replacement.
  const SherpaOnnxOfflineStream *original_features_ja = SherpaOnnxCreateOfflineStream(asr);
  const SherpaOnnxOfflineStream *original_features_auto = SherpaOnnxCreateOfflineStream(asr);
  set_language(asr, config, "zh");
  const SherpaOnnxOfflineRecognizerResult *forced_ja = decode(asr, ja, NULL, "config_zh_on_ja", NULL);
  const SherpaOnnxOfflineRecognizerResult *forced_zh = decode(asr, zh, NULL, "config_zh_on_zh", NULL);
  const SherpaOnnxOfflineRecognizerResult *forced_original_ja =
      decode(asr, ja, original_features_ja, "config_zh_on_ja_original_features", NULL);
  set_language(asr, config, "auto");
  const SherpaOnnxOfflineRecognizerResult *restored_ja = decode(asr, ja, NULL, "restored_auto_ja", NULL);
  const SherpaOnnxOfflineRecognizerResult *restored_original_ja =
      decode(asr, ja, original_features_auto, "restored_auto_ja_original_features", NULL);
  const SherpaOnnxOfflineRecognizerResult *restored_zh = decode(asr, zh, NULL, "restored_auto_zh", NULL);

  printf("checks stream_option_unchanged=%d forced_ja_tag_zh=%d forced_zh_tag_zh=%d "
         "forced_same_text_with_original_features=%d forced_same_timestamps_with_original_features=%d "
         "restored_ja_same_text=%d restored_ja_same_timestamps=%d "
         "restored_ja_original_features_same_text=%d restored_ja_original_features_same_timestamps=%d "
         "restored_zh_same_text=%d restored_zh_same_timestamps=%d\n",
         same_text(auto_ja, stream_ja), strcmp(forced_ja->lang, "<|zh|>") == 0,
         strcmp(forced_zh->lang, "<|zh|>") == 0, same_text(forced_ja, forced_original_ja),
         same_alignment(forced_ja, forced_original_ja),
         same_text(auto_ja, restored_ja), same_alignment(auto_ja, restored_ja),
         same_text(auto_ja, restored_original_ja), same_alignment(auto_ja, restored_original_ja),
         same_text(auto_zh, restored_zh), same_alignment(auto_zh, restored_zh));
  // SenseVoice generates its lang token, independently of the requested language.
  int switched = strcmp(auto_ja->lang, "<|ja|>") == 0 && strcmp(auto_zh->lang, "<|zh|>") == 0 &&
      same_text(auto_ja, stream_ja) && same_alignment(auto_ja, stream_ja) &&
      !same_text(auto_ja, forced_original_ja) && same_text(auto_ja, restored_original_ja) &&
      same_alignment(auto_ja, restored_original_ja);

  const SherpaOnnxOfflineRecognizerResult *results[] = {auto_zh, auto_ja, stream_ja, forced_ja,
      forced_zh, forced_original_ja, restored_ja, restored_original_ja, restored_zh};
  for (size_t i = 0; i < sizeof(results) / sizeof(results[0]); ++i) {
    SherpaOnnxDestroyOfflineRecognizerResult(results[i]);
  }
  SherpaOnnxDestroyOfflineRecognizer(asr);
  SherpaOnnxFreeWave(zh);
  SherpaOnnxFreeWave(ja);
  return switched ? EXIT_SUCCESS : EXIT_FAILURE;
}
