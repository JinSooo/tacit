#ifndef TACIT_QWEN_REPETITION_H
#define TACIT_QWEN_REPETITION_H

// One counter per decode. Match identical token IDs, never characters in the
// user's text. Ordinary repetitions and repeated phrases can be real speech.
typedef struct {
    int token;
    int count;
} tacit_qwen_run;

static inline int tacit_qwen_runaway(tacit_qwen_run *run, int token) {
    run->count = run->token == token ? run->count + 1 : 1;
    run->token = token;
    return run->count >= 128;
}

#endif
