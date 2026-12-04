/* webpod-wasix (WEBPOD_WASIX_CFLAGS): wasi-libc's <unistd.h> with what WASI preview 1 lacks and wasix-lite has: the
 * process's and its parent's ids (wasix_32v1's proc_id, proc_parent), its user and group (root's), alarm. */
#ifndef WEBPOD_WASIX_UNISTD_H
#define WEBPOD_WASIX_UNISTD_H
#ifndef _WASI_EMULATED_GETPID
#define _WASI_EMULATED_GETPID 1
#endif
#include_next <unistd.h>
/* The threads build (-pthread: _REENTRANT): wasi-libc's has musl's semaphores (sem_init, sem_wait, sem_timedwait,
 * sem_post), whose waits answer EINTR once a handler ran (libwebpod-wasix's, webpod-wasix-thread.c), but its unistd.h
 * leaves _POSIX_SEMAPHORES out; what looks for it waits on them, as on musl, rather than on a pthread condition, whose
 * wait a signal does not end (CPython's locks and joins: Ctrl-C's KeyboardInterrupt in a join). */
#if defined(_REENTRANT) && !defined(_POSIX_SEMAPHORES)
#define _POSIX_SEMAPHORES _POSIX_VERSION
#endif
#ifdef __cplusplus
extern "C" {
#endif
pid_t getppid(void);
uid_t getuid(void);
uid_t geteuid(void);
gid_t getgid(void);
gid_t getegid(void);
unsigned alarm(unsigned);
#ifdef __cplusplus
}
#endif
#endif
