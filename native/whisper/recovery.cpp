#include "recovery.h"
#include "whisper.h"

#include <algorithm>
#include <cmath>
#include <memory>
#include <mutex>
#include <string>

namespace {
struct Recovery {
    std::unique_ptr<whisper_context, decltype(&whisper_free)> model{nullptr, whisper_free};
    std::string text;
};
}

void *tacit_whisper_open(const char *model_path_utf8) {
    if (!model_path_utf8 || !*model_path_utf8) return nullptr;
    try {
        // Native model diagnostics can include private filesystem paths or decoded tokens.
        static std::once_flag logging;
        std::call_once(logging, [] {
            whisper_log_set([](ggml_log_level, const char *, void *) {}, nullptr);
        });
        auto recovery = std::make_unique<Recovery>();
        auto params = whisper_context_default_params();
        recovery->model.reset(whisper_init_from_file_with_params(model_path_utf8, params));
        return recovery->model ? recovery.release() : nullptr;
    } catch (...) {
        return nullptr;
    }
}

int tacit_whisper_transcribe(void *context, const float *samples, int32_t count,
                            const char **text_utf8, const char **language) {
    if (!text_utf8 || !language) return -1;
    *text_utf8 = "";
    *language = "";
    if (!context || !samples || count <= 0) return -1;
    try {
        if (!std::all_of(samples, samples + count, [](float x) { return std::isfinite(x); })) return -1;
        if (std::all_of(samples, samples + count, [](float x) { return x == 0.0f; })) return 0;

        auto &recovery = *static_cast<Recovery *>(context);
        auto *model = recovery.model.get();
        auto params = whisper_full_default_params(WHISPER_SAMPLING_BEAM_SEARCH);
        params.greedy.best_of = whisper_full_default_params(WHISPER_SAMPLING_GREEDY).greedy.best_of;
        params.language = "auto";
        params.translate = false;
        params.no_context = true;
        params.no_timestamps = true;
        params.print_progress = false;
        params.print_realtime = false;
        params.print_timestamps = false;
        if (whisper_full(model, params, samples, count) != 0) return -1;

        recovery.text.clear();
        const auto segments = whisper_full_n_segments(model);
        for (int i = 0; i < segments; ++i) {
            recovery.text += whisper_full_get_segment_text(model, i);
        }
        const auto *detected = whisper_lang_str(whisper_full_lang_id(model));
        *text_utf8 = recovery.text.c_str();
        *language = detected ? detected : "";
        return 0;
    } catch (...) {
        return -1;
    }
}

void tacit_whisper_close(void *context) {
    delete static_cast<Recovery *>(context);
}
