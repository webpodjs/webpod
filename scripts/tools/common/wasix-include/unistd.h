/* webpod-wasix (WEBPOD_WASIX_CFLAGS): wasi-libc's <unistd.h> with what WASI preview 1 lacks and wasix-lite has: the
 * process's and its parent's ids (wasix_32v1's proc_id, proc_parent), alarm. */
#ifndef WEBPOD_WASIX_UNISTD_H
#define WEBPOD_WASIX_UNISTD_H
#ifndef _WASI_EMULATED_GETPID
#define _WASI_EMULATED_GETPID 1
#endif
#include_next <unistd.h>
#ifdef __cplusplus
extern "C" {
#endif
pid_t getppid(void);
unsigned alarm(unsigned);
#ifdef __cplusplus
}
#endif
#endif
