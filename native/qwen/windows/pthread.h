#pragma once

#define WIN32_LEAN_AND_MEAN
#include <windows.h>

typedef HANDLE pthread_t;
typedef SRWLOCK pthread_mutex_t;
typedef CONDITION_VARIABLE pthread_cond_t;
#define PTHREAD_MUTEX_INITIALIZER SRWLOCK_INIT
#define PTHREAD_COND_INITIALIZER CONDITION_VARIABLE_INIT

static inline void pthread_mutex_init(pthread_mutex_t *mutex, const void *attr) {
    (void)attr;
    InitializeSRWLock(mutex);
}
static inline void pthread_mutex_lock(pthread_mutex_t *mutex) { AcquireSRWLockExclusive(mutex); }
static inline void pthread_mutex_unlock(pthread_mutex_t *mutex) { ReleaseSRWLockExclusive(mutex); }
static inline void pthread_mutex_destroy(pthread_mutex_t *mutex) { (void)mutex; }

static inline void pthread_cond_init(pthread_cond_t *cond, const void *attr) {
    (void)attr;
    InitializeConditionVariable(cond);
}
static inline void pthread_cond_wait(pthread_cond_t *cond, pthread_mutex_t *mutex) {
    SleepConditionVariableSRW(cond, mutex, INFINITE, 0);
}
static inline void pthread_cond_signal(pthread_cond_t *cond) { WakeConditionVariable(cond); }
static inline void pthread_cond_broadcast(pthread_cond_t *cond) { WakeAllConditionVariable(cond); }
static inline void pthread_cond_destroy(pthread_cond_t *cond) { (void)cond; }

int pthread_create(pthread_t *thread, const void *attr, void *(*run)(void *), void *arg);
void pthread_join(pthread_t thread, void **result);
