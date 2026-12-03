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

/* sockets (webpod-wasix-sock.c, webpod-wasix-netdb.c: stage 3): wasix_32v1's sock_* and resolve, and preview 1's
 * sock_recv, sock_send and sock_shutdown (wasi/api.h's __wasi_sock_*) */
int32_t __wasix_sock_open(int32_t af, int32_t type, int32_t proto, int32_t ret_fd) WASIX_IMPORT(sock_open);
int32_t __wasix_sock_bind(int32_t fd, int32_t addr) WASIX_IMPORT(sock_bind);
int32_t __wasix_sock_listen(int32_t fd, int32_t backlog) WASIX_IMPORT(sock_listen);
int32_t __wasix_sock_accept_v2(int32_t fd, int32_t fdflags, int32_t ret_fd, int32_t ret_addr) WASIX_IMPORT(sock_accept_v2);
int32_t __wasix_sock_connect(int32_t fd, int32_t addr) WASIX_IMPORT(sock_connect);
int32_t __wasix_sock_recv_from(int32_t fd, int32_t iovs, int32_t iovs_len, int32_t riflags, int32_t ret_size, int32_t ret_roflags,
                               int32_t ret_addr) WASIX_IMPORT(sock_recv_from);
int32_t __wasix_sock_send_to(int32_t fd, int32_t iovs, int32_t iovs_len, int32_t siflags, int32_t addr, int32_t ret_size)
    WASIX_IMPORT(sock_send_to);
int32_t __wasix_sock_status(int32_t fd, int32_t ret_status) WASIX_IMPORT(sock_status);
int32_t __wasix_sock_addr_local(int32_t fd, int32_t ret_addr) WASIX_IMPORT(sock_addr_local);
int32_t __wasix_sock_addr_peer(int32_t fd, int32_t ret_addr) WASIX_IMPORT(sock_addr_peer);
int32_t __wasix_sock_set_opt_flag(int32_t fd, int32_t opt, int32_t flag) WASIX_IMPORT(sock_set_opt_flag);
int32_t __wasix_sock_get_opt_flag(int32_t fd, int32_t opt, int32_t ret_flag) WASIX_IMPORT(sock_get_opt_flag);
int32_t __wasix_sock_set_opt_time(int32_t fd, int32_t opt, int32_t time) WASIX_IMPORT(sock_set_opt_time);
int32_t __wasix_sock_get_opt_time(int32_t fd, int32_t opt, int32_t ret_time) WASIX_IMPORT(sock_get_opt_time);
int32_t __wasix_sock_set_opt_size(int32_t fd, int32_t opt, int64_t size) WASIX_IMPORT(sock_set_opt_size);
int32_t __wasix_sock_get_opt_size(int32_t fd, int32_t opt, int32_t ret_size) WASIX_IMPORT(sock_get_opt_size);
int32_t __wasix_resolve(int32_t host, int32_t host_len, int32_t port, int32_t addrs, int32_t naddrs, int32_t ret_count)
    WASIX_IMPORT(resolve);

/* sock_open's address family (__wasi_address_family_t) and type (__wasi_sock_type_t); an address and port
 * (__wasi_addr_port_t: 110 bytes, aligned to 2: the port the number itself, the address's bytes in network order, an
 * IPv6 address's flow info and scope id in 16-bit halves, the high first) and an address (__wasi_addr_ip_t, resolve's);
 * sock_set_opt_*'s options (__wasi_sock_option_t), the time of one (__wasi_option_timestamp_t), sock_status's states;
 * wasix's flags of a call: riflags' RECV_DONT_WAIT, siflags' SEND_DONT_WAIT. */
#define WASIX_AF_UNSPEC 0
#define WASIX_AF_INET4 1
#define WASIX_AF_INET6 2
#define WASIX_AF_UNIX 3
#define WASIX_SOCK_STREAM 1
#define WASIX_SOCK_DGRAM 2
#define WASIX_SOCK_RAW 3
#define WASIX_SOCK_SEQPACKET 4
typedef struct {
  uint8_t tag;
  union {
    struct {
      uint16_t port;
      uint8_t addr[4];
    } inet4;
    struct {
      uint16_t port;
      uint8_t addr[16];
      uint16_t flow_info1, flow_info0, scope_id1, scope_id0;
    } inet6;
    char unix_path[108];
  } u;
} __attribute__((__aligned__(2))) wasix_addr_port_t;
_Static_assert(sizeof(wasix_addr_port_t) == 110 && __builtin_offsetof(wasix_addr_port_t, u) == 2, "api_wasix.h's __wasi_addr_port_t");
_Static_assert(__builtin_offsetof(wasix_addr_port_t, u.inet6.flow_info1) == 20, "api_wasix.h's __wasi_addr_ip6_t");
typedef struct {
  uint8_t tag;
  uint8_t pad;
  uint8_t addr[16];
} __attribute__((__aligned__(2))) wasix_addr_ip_t;
_Static_assert(sizeof(wasix_addr_ip_t) == 18, "api_wasix.h's __wasi_addr_ip_t");
typedef struct {
  uint8_t tag; /* WASIX_OPTION_NONE, WASIX_OPTION_SOME */
  uint64_t ns;
} wasix_option_timestamp_t;
_Static_assert(sizeof(wasix_option_timestamp_t) == 16, "api_wasix.h's __wasi_option_timestamp_t");
#define WASIX_SOCK_OPTION_REUSE_PORT 1
#define WASIX_SOCK_OPTION_REUSE_ADDR 2
#define WASIX_SOCK_OPTION_NO_DELAY 3
#define WASIX_SOCK_OPTION_ONLY_V6 5
#define WASIX_SOCK_OPTION_BROADCAST 6
#define WASIX_SOCK_OPTION_LISTENING 10
#define WASIX_SOCK_OPTION_LAST_ERROR 11
#define WASIX_SOCK_OPTION_KEEP_ALIVE 12
#define WASIX_SOCK_OPTION_LINGER 13
#define WASIX_SOCK_OPTION_RECV_BUF_SIZE 15
#define WASIX_SOCK_OPTION_SEND_BUF_SIZE 16
#define WASIX_SOCK_OPTION_RECV_TIMEOUT 19
#define WASIX_SOCK_OPTION_SEND_TIMEOUT 20
#define WASIX_SOCK_OPTION_TTL 23
#define WASIX_SOCK_OPTION_PROTO 26
#define WASIX_SOCK_STATUS_OPENING 0
#define WASIX_SOCK_STATUS_OPENED 1
#define WASIX_SOCK_STATUS_CLOSED 2
#define WASIX_SOCK_STATUS_FAILED 3
#define WASIX_RIFLAGS_RECV_DONT_WAIT 8
#define WASIX_SIFLAGS_SEND_DONT_WAIT 1

/* A file's mode bits, which host-exec's runner gives in preview 1's filestat where it has none (webpod-wasix-stat.c):
 * a u32 in the padding after filetype, this flag | (st_mode & 07777); 0 (no flag) from a runner without them. Ours,
 * not WASIX's. */
#define WEBPOD_FILESTAT_MODE_OFFSET 20
#define WEBPOD_FILESTAT_MODE 0x80000000u

/* __wasm_signal's answer to the runner (signal.c): what the call the signal came in should do. */
#define WASIX_SIGNAL_INTERRUPTED 0 /* a handler ran: a blocking call returns EINTR */
#define WASIX_SIGNAL_DEFAULT 1     /* the default action: the runner ends the process as by the signal */
#define WASIX_SIGNAL_RESTART 2     /* ignored, held (blocked), or a handler of SA_RESTART ran: the call goes on */
#endif
