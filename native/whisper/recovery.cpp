#include "recovery.h"
#include "whisper.h"

#include <algorithm>
#include <cmath>
#include <filesystem>
#include <fstream>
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
        // Convert UTF-8 to the platform's native path, including Windows surrogate pairs.
        std::ifstream file(std::filesystem::u8path(model_path_utf8), std::ios::binary);
        if (!file.is_open()) return nullptr;
        whisper_model_loader loader{};
        loader.context = &file;
        loader.read = [](void *ctx, void *out, size_t bytes) {
            auto &stream = *static_cast<std::ifstream *>(ctx);
            stream.read(static_cast<char *>(out), static_cast<std::streamsize>(bytes));
            return static_cast<size_t>(stream.gcount());
        };
        loader.eof = [](void *ctx) { return !static_cast<std::ifstream *>(ctx)->good(); };
        loader.close = [](void *ctx) { static_cast<std::ifstream *>(ctx)->close(); };
        auto recovery = std::make_unique<Recovery>();
        recovery->model.reset(whisper_init_with_params(&loader, whisper_context_default_params()));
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
        // A meeting boundary can leave a few samples. They cannot form even the
        // reflected half-window Whisper needs for its first frame.
        if (count <= WHISPER_N_FFT / 2) return 0;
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
