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
int32_t __wasix_proc_spawn3(int32_t name, int32_t name_len, int32_t args, int32_t args_len, int32_t envs, int32_t envs_len,
                            int32_t fd_ops, int32_t fd_ops_len, int32_t signals, int32_t signals_len, int32_t search_path,
                            int32_t path, int32_t path_len, int32_t ret_pid) WASIX_IMPORT(proc_spawn3);
int32_t __wasix_proc_join(int32_t pid, int32_t flags, int32_t ret_status) WASIX_IMPORT(proc_join);
/* (preview 1's: with wasix-lite, the signal numbers are wasix_32v1's, Linux's) */
int32_t __wasix_proc_raise(int32_t sig) WASIP1_IMPORT(proc_raise);

/* fd_fdflags_get / set's FD_CLOEXEC (__WASI_FDFLAGSEXT_CLOEXEC); proc_signals_get's dispositions. */
#define WASIX_FDFLAGSEXT_CLOEXEC 1
#define WASIX_DISPOSITION_DEFAULT 0
#define WASIX_DISPOSITION_IGNORE 1

/* proc_spawn3's fd operations (api_wasix.h's __wasi_proc_spawn_fd_op_t: 56 bytes, aligned to 8) and its signal
 * dispositions (__wasi_signal_disposition_t); proc_join's pid (__wasi_option_pid_t), flags and status
 * (__wasi_join_status_t). */
typedef struct {
  uint8_t cmd;
  uint32_t fd;
  uint32_t src_fd;
  const char *path;
  uint32_t path_len;
  uint32_t dirflags;
  uint16_t oflags;
  uint64_t fs_rights_base;
  uint64_t fs_rights_inheriting;
  uint16_t fdflags;
  uint16_t fdflagsext;
} __attribute__((__aligned__(8))) wasix_fd_op_t;
_Static_assert(sizeof(wasix_fd_op_t) == 56, "api_wasix.h's __wasi_proc_spawn_fd_op_t");
_Static_assert(__builtin_offsetof(wasix_fd_op_t, oflags) == 24 && __builtin_offsetof(wasix_fd_op_t, fdflagsext) == 50, "api_wasix.h's layout");
#define WASIX_FD_OP_CLOSE 0
#define WASIX_FD_OP_DUP2 1
#define WASIX_FD_OP_OPEN 2
#define WASIX_FD_OP_CHDIR 3
#define WASIX_FD_OP_FCHDIR 4
typedef struct {
  uint8_t sig;
  uint8_t disp;
} wasix_signal_disposition_t;
typedef struct {
  uint8_t tag;
  uint32_t pid;
} wasix_option_pid_t;
#define WASIX_OPTION_NONE 0
#define WASIX_OPTION_SOME 1
#define WASIX_JOIN_NON_BLOCKING 1
#define WASIX_JOIN_WAKE_STOPPED 2
typedef struct {
  uint8_t tag;
  uint16_t code; /* exit_normal's errno, exit_signal's exit code */
  uint8_t sig;   /* exit_signal's signal (offset 4); stopped's is at offset 2: code's low byte */
} wasix_join_status_t;
_Static_assert(sizeof(wasix_join_status_t) == 6, "api_wasix.h's __wasi_join_status_t");
#define WASIX_JOIN_NOTHING 0
#define WASIX_JOIN_EXIT_NORMAL 1
#define WASIX_JOIN_EXIT_SIGNAL 2
#define WASIX_JOIN_STOPPED 3

/* __wasm_signal's answer to the runner (signal.c): what the call the signal came in should do. */
#define WASIX_SIGNAL_INTERRUPTED 0 /* a handler ran: a blocking call returns EINTR */
#define WASIX_SIGNAL_DEFAULT 1     /* the default action: the runner ends the process as by the signal */
#define WASIX_SIGNAL_RESTART 2     /* ignored, held (blocked), or a handler of SA_RESTART ran: the call goes on */
#endif
