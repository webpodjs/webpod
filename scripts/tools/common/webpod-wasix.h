/* webpod-wasix's imports (common/webpod-wasix-*.c): the functions of wasix_32v1 (Wasmer's extension of WASI preview 1)
 * the library calls, with the names and signatures of wasix-libc's api_wasix.h (wasix-org/wasix-libc 2025b44a,
 * generated from wasix_v1.witx), as host-exec's wasix-lite runner provides them (docs/design/wasix-lite.md). A program
 * imports what it calls and no more: each import is a function only the library's functions that need it use. */
#ifndef WEBPOD_WASIX_H
#define WEBPOD_WASIX_H
#include <stdint.h>

#define WASIX_IMPORT(name) __attribute__((__import_module__("wasix_32v1"), __import_name__(#name)))
#define WASIP1_IMPORT(name) __attribute__((__import_module__("wasi_snapshot_preview1"), __import_name__(#name)))

/* (an errno of WASI's: the same numbers as wasi-libc's errno) */
int32_t __wasix_fd_dup(int32_t fd, int32_t ret_fd) WASIX_IMPORT(fd_dup);
int32_t __wasix_fd_dup2(int32_t fd, int32_t min_result_fd, int32_t cloexec, int32_t ret_fd) WASIX_IMPORT(fd_dup2);
int32_t __wasix_fd_pipe(int32_t ret_fd0, int32_t ret_fd1) WASIX_IMPORT(fd_pipe);
int32_t __wasix_fd_fdflags_get(int32_t fd, int32_t ret_flags) WASIX_IMPORT(fd_fdflags_get);
int32_t __wasix_fd_fdflags_set(int32_t fd, int32_t flags) WASIX_IMPORT(fd_fdflags_set);
int32_t __wasix_chdir(int32_t path, int32_t path_len) WASIX_IMPORT(chdir);
int32_t __wasix_proc_id(int32_t ret_pid) WASIX_IMPORT(proc_id);
int32_t __wasix_proc_parent(int32_t pid, int32_t ret_pid) WASIX_IMPORT(proc_parent);
int32_t __wasix_proc_signal(int32_t pid, int32_t sig) WASIX_IMPORT(proc_signal);
int32_t __wasix_proc_raise_interval(int32_t sig, int64_t interval_ns, int32_t repeat) WASIX_IMPORT(proc_raise_interval);
int32_t __wasix_proc_signals_sizes_get(int32_t ret_count) WASIX_IMPORT(proc_signals_sizes_get);
int32_t __wasix_proc_signals_get(int32_t buf) WASIX_IMPORT(proc_signals_get);
void __wasix_callback_signal(int32_t name, int32_t name_len) WASIX_IMPORT(callback_signal);
/* (preview 1's: with wasix-lite, the signal numbers are wasix_32v1's, Linux's) */
int32_t __wasix_proc_raise(int32_t sig) WASIP1_IMPORT(proc_raise);

/* fd_fdflags_get / set's FD_CLOEXEC (__WASI_FDFLAGSEXT_CLOEXEC); proc_signals_get's dispositions. */
#define WASIX_FDFLAGSEXT_CLOEXEC 1
#define WASIX_DISPOSITION_DEFAULT 0
#define WASIX_DISPOSITION_IGNORE 1

/* __wasm_signal's answer to the runner (signal.c): what the call the signal came in should do. */
#define WASIX_SIGNAL_INTERRUPTED 0 /* a handler ran: a blocking call returns EINTR */
#define WASIX_SIGNAL_DEFAULT 1     /* the default action: the runner ends the process as by the signal */
#define WASIX_SIGNAL_RESTART 2     /* ignored, held (blocked), or a handler of SA_RESTART ran: the call goes on */
#endif
