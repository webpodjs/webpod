/* webpod-wasix (WEBPOD_WASIX_CFLAGS): wasi-libc's <fcntl.h>, with O_CLOEXEC a flag of its own (wasi-libc's is 0: WASI
 * preview 1 has no exec) that pipe2 and dup3 take. wasi-libc's open ignores it (a bit it does not look at: bits 0-23 are
 * the WASI flags, 24-28 the access modes), so a file opened with it is not closed on a spawn yet. */
#ifndef WEBPOD_WASIX_FCNTL_H
#define WEBPOD_WASIX_FCNTL_H
#include_next <fcntl.h>
#undef O_CLOEXEC
#define O_CLOEXEC 0x40000000
#endif
