/* webpod-wasix (WEBPOD_WASIX_CFLAGS): wasi-libc's <stdio.h> with popen and pclose, which its wasip1 target leaves out
 * (webpod-wasix-spawn.c: /bin/sh -c, the guest's shell, on wasix-lite's proc_spawn3). */
#ifndef WEBPOD_WASIX_STDIO_H
#define WEBPOD_WASIX_STDIO_H
#include_next <stdio.h>
#ifdef __cplusplus
extern "C" {
#endif
FILE *popen(const char *, const char *);
int pclose(FILE *);
#ifdef __cplusplus
}
#endif
#endif
