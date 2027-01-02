#pragma once
#include <stdint.h>
#include <stddef.h>

// View objects and their owner are main-thread-only. The engine invokes
// request on its own thread. Copy the borrowed bytes before returning and
// send exactly one reply (including cancellation) on any thread.
typedef struct TacitSurface TacitSurface;
typedef struct TacitCall TacitCall;
typedef void (*TacitRequest)(uint64_t, TacitCall *, const uint8_t *, size_t);
typedef void *(*TacitMakeControl)(uint64_t);
typedef void (*TacitSetControl)(void *, const uint8_t *, size_t);

TacitSurface *tacit_nsh_open(uint64_t owner, const uint8_t *params, size_t length,
                            TacitRequest request, TacitMakeControl make, TacitSetControl update);
void *tacit_nsh_view(const TacitSurface *surface); // +0
void tacit_nsh_send(const TacitSurface *surface, const char *event, const uint8_t *bytes, size_t length);
void tacit_nsh_reply(TacitCall *call, const uint8_t *bytes, size_t length, const char *failure);
void tacit_nsh_close(TacitSurface *surface);
