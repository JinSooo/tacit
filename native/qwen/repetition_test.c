#include "repetition.h"

int main(void) {
    // Alternating and frequently repeated tokens do not form a continuous run.
    tacit_qwen_run run = {0};
    for (int i = 0; i < 2048; ++i) {
        if (tacit_qwen_runaway(&run, i % 2)) return 1;
    }
    for (int i = 0; i < 127; ++i) {
        if (tacit_qwen_runaway(&run, 23)) return 2;
    }
    if (tacit_qwen_runaway(&run, 0)) return 3;
    for (int i = 0; i < 127; ++i) {
        if (tacit_qwen_runaway(&run, 23)) return 4;
    }
    if (!tacit_qwen_runaway(&run, 23)) return 5;

    // Separate recordings cannot inherit the last token or the count.
    tacit_qwen_run next = {0};
    if (tacit_qwen_runaway(&next, 23)) return 6;
    for (int i = 0; i < 127; ++i) {
        if (tacit_qwen_runaway(&next, 0)) return 7;
    }
    return tacit_qwen_runaway(&next, 0) ? 0 : 8;
}
