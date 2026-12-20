#pragma once

#include <stdio.h>
#include <stddef.h>
#include <string.h>

FILE *tacit_qwen_fopen(const char *path, const char *mode);
void *tacit_qwen_map(const char *path, size_t *size);
void tacit_qwen_unmap(void *base, size_t size);
double tacit_qwen_time_ms(void);
int tacit_qwen_has_avx2(void);

typedef struct tacit_qwen_directory DIR;
struct dirent {
    char d_name[256];
};
DIR *opendir(const char *path);
struct dirent *readdir(DIR *dir);
void closedir(DIR *dir);

#ifdef TACIT_QWEN_UPSTREAM
// The CLI's diagnostics must stay out of the worker's stdio protocol.
#define fopen tacit_qwen_fopen
#define strdup _strdup
#define fprintf(...) ((void)0)
#define printf(...) ((void)0)
#define fflush(...) ((void)0)
#endif
