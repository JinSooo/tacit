// Run the pinned library's empty test model. Check encoder invocations, not elapsed time.
#include "recovery.h"
#include "whisper.h"

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <limits>
#include <memory>
#include <vector>

int main(int argc, char **argv) {
    if (argc != 2) return 1;
    int count = 0;
    whisper_log_set([](ggml_log_level, const char *line, void *user) {
        if (!std::strstr(line, "encode time =")) return;
        if (const char *sep = std::strchr(line, '/')) {
            *static_cast<int *>(user) = std::atoi(sep + 1);
        }
    }, &count);

    auto options = whisper_context_default_params();
    options.use_gpu = false;
    std::unique_ptr<whisper_context, decltype(&whisper_free)> model(
        whisper_init_from_file_with_params(argv[1], options), whisper_free);
    if (!model) return 1;
    auto params = whisper_full_default_params(WHISPER_SAMPLING_BEAM_SEARCH);
    params.language = "auto";
    params.no_context = true;
    params.no_timestamps = true;
    const std::vector<float> samples(31 * WHISPER_SAMPLE_RATE, 0.01f);
    int expected = 0;
    auto check = [&](const char *name, int seconds, int encodes) {
        if (whisper_full(model.get(), params, samples.data(), seconds * WHISPER_SAMPLE_RATE)) {
            std::fprintf(stderr, "%s failed to decode\n", name);
            return false;
        }
        expected += encodes;
        count = 0;
        whisper_print_timings(model.get());
        if (count == expected) return true;
        std::fprintf(stderr, "%s: expected %d cumulative encodes, got %d\n", name, expected, count);
        return false;
    };

    if (!check("auto", 1, 1) || !check("next call, two windows", 31, 2)) return 1;
    params.language = "en";
    if (!check("known language", 1, 1)) return 1;
    params.language = "auto";
    params.offset_ms = 200;
    if (!check("nonzero offset", 1, 2)) return 1;
    params.offset_ms = 0;
    params.abort_callback = [](void *) { return false; };
    if (!check("cancellation enabled", 1, 2)) return 1;
    params.abort_callback = nullptr;
    params.audio_ctx = 750;
    if (!check("shorter context", 1, 2)) return 1;
    params.audio_ctx = 0;
    if (!check("restore default context", 1, 2) || !check("auto again", 1, 1)) return 1;
    model.reset();

    // A tiny fragment must not turn the rest of a manual selection into a failed retry.
    std::unique_ptr<void, decltype(&tacit_whisper_close)> worker(tacit_whisper_open(argv[1]), tacit_whisper_close);
    if (!worker) return 1;
    const char *text = nullptr;
    const char *language = nullptr;
    for (const int n : {1, 40, 41, WHISPER_N_FFT / 2}) {
        text = language = "previous";
        if (tacit_whisper_transcribe(worker.get(), samples.data(), n, &text, &language) != 0 ||
            !text || *text || !language || *language) {
            std::fprintf(stderr, "expected no speech for %d samples\n", n);
            return 1;
        }
    }
    const float invalid = std::numeric_limits<float>::quiet_NaN();
    if (tacit_whisper_transcribe(worker.get(), &invalid, 1, &text, &language) == 0) return 1;
    if (tacit_whisper_transcribe(worker.get(), samples.data(), 0, &text, &language) == 0) return 1;
    return 0;
}
