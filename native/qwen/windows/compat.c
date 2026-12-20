#include "compat.h"
#include "pthread.h"
#include <intrin.h>
#include <process.h>
#include <stdlib.h>
#include <wchar.h>

#if !defined(__x86_64__) && !defined(_M_X64)
#error "The Windows Qwen library requires x64"
#endif

static wchar_t *wide_path(const char *path) {
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, NULL, 0);
    if (!n) return NULL;
    wchar_t *wide = malloc((size_t)n * sizeof(*wide));
    if (!wide) return NULL;
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, wide, n)) {
        free(wide);
        return NULL;
    }
    for (wchar_t *p = wide; *p; ++p) if (*p == L'/') *p = L'\\';
    return wide;
}

FILE *tacit_qwen_fopen(const char *path, const char *mode) {
    // All upstream file opens are reads. Using a wide path avoids the active code page.
    if (strcmp(mode, "rb") != 0) return NULL;
    wchar_t *wide = wide_path(path);
    if (!wide) return NULL;
    FILE *file = _wfopen(wide, L"rb");
    free(wide);
    return file;
}

void *tacit_qwen_map(const char *path, size_t *size) {
    wchar_t *wide = wide_path(path);
    if (!wide) return NULL;
    HANDLE file = CreateFileW(wide, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_DELETE, NULL, OPEN_EXISTING, 0, NULL);
    free(wide);
    if (file == INVALID_HANDLE_VALUE) return NULL;

    LARGE_INTEGER length;
    HANDLE mapping = NULL;
    if (GetFileSizeEx(file, &length) && length.QuadPart >= 8) {
        mapping = CreateFileMappingW(file, NULL, PAGE_READONLY, 0, 0, NULL);
    }
    CloseHandle(file);
    if (!mapping) return NULL;
    void *base = MapViewOfFile(mapping, FILE_MAP_READ, 0, 0, 0);
    CloseHandle(mapping);
    if (base) *size = (size_t)length.QuadPart;
    return base;
}

void tacit_qwen_unmap(void *base, size_t size) {
    (void)size;
    UnmapViewOfFile(base);
}

double tacit_qwen_time_ms(void) {
    LARGE_INTEGER count, frequency;
    QueryPerformanceCounter(&count);
    QueryPerformanceFrequency(&frequency);
    return (double)count.QuadPart * 1000.0 / (double)frequency.QuadPart;
}

struct tacit_qwen_directory {
    HANDLE handle;
    WIN32_FIND_DATAW data;
    struct dirent entry;
    int pending;
};

DIR *opendir(const char *path) {
    char glob[4096];
    int n = snprintf(glob, sizeof(glob), "%s/*", path);
    if (n < 0 || (size_t)n >= sizeof(glob)) return NULL;
    wchar_t *wide = wide_path(glob);
    if (!wide) return NULL;
    DIR *dir = malloc(sizeof(*dir));
    if (dir) {
        dir->handle = FindFirstFileW(wide, &dir->data);
        dir->pending = 1;
        if (dir->handle == INVALID_HANDLE_VALUE) {
            free(dir);
            dir = NULL;
        }
    }
    free(wide);
    return dir;
}

struct dirent *readdir(DIR *dir) {
    do {
        if (!dir->pending && !FindNextFileW(dir->handle, &dir->data)) return NULL;
        dir->pending = 0;
        if (!(dir->data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) &&
            WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, dir->data.cFileName, -1,
                dir->entry.d_name, sizeof(dir->entry.d_name), NULL, NULL)) return &dir->entry;
    } while (1);
}

void closedir(DIR *dir) {
    FindClose(dir->handle);
    free(dir);
}

struct thread_start {
    void *(*run)(void *);
    void *arg;
};

static unsigned __stdcall start_worker(void *data) {
    struct thread_start start = *(struct thread_start *)data;
    free(data);
    start.run(start.arg);
    return 0;
}

int pthread_create(pthread_t *thread, const void *attr, void *(*run)(void *), void *arg) {
    (void)attr;
    struct thread_start *start = malloc(sizeof(*start));
    if (!start) return -1;
    *start = (struct thread_start){run, arg};
    *thread = (HANDLE)_beginthreadex(NULL, 0, start_worker, start, 0, NULL);
    if (*thread) return 0;
    free(start);
    return -1;
}

void pthread_join(pthread_t thread, void **result) {
    WaitForSingleObject(thread, INFINITE);
    CloseHandle(thread);
    if (result) *result = NULL;
}

__attribute__((target("xsave")))
static int avx_enabled_by_os(void) {
    return (_xgetbv(0) & 6) == 6;
}

int tacit_qwen_has_avx2(void) {
    if (getenv("TACIT_QWEN_DISABLE_AVX2")) return 0;
    int info[4];
    __cpuid(info, 0);
    if (info[0] < 7) return 0;
    __cpuid(info, 1);
    const int required = (1 << 12) | (1 << 27) | (1 << 28); // FMA, OSXSAVE, AVX
    if ((info[2] & required) != required || !avx_enabled_by_os()) return 0;
    __cpuidex(info, 7, 0);
    return (info[1] & (1 << 5)) != 0;
}
