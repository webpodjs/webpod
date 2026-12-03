/* webpod-wasix (WEBPOD_WASIX_CFLAGS): sigset_t as musl's, a set of 1024 signals (wasi-libc's wasip1 headers have a
 * placeholder of one byte, there being no signals in WASI preview 1). Under wasi-libc's guard, so every header that
 * names the type (signal.h, poll.h, sys/select.h) has this one. wasi-libc's ppoll and pselect, built with the
 * placeholder, take a pointer to it as before. */
#ifndef __wasilibc___typedef_sigset_t_h
#define __wasilibc___typedef_sigset_t_h
typedef struct __sigset_t { unsigned long __bits[128/sizeof(long)]; } sigset_t;
#endif
