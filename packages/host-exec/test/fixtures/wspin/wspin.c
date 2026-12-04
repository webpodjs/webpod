// wspin: a WASI program that keeps writing to a file until it is killed, for the tests of a kill (cases.js:
// wasi-kill-*). No libc: clang --target=wasm32 and wasm-ld (build.sh); three builds, the same commands:
//   wspin.wasm          preview 1 (wasi-worker.js runs it on the process's Worker)
// wspin-x.wasm -DWASIX: imports wasix_32v1 (proc_id), so it runs on a thread of the process
// wspin-t.wasm -DTHREADS: a shared memory it imports and wasi's thread-spawn
// Commands (argv[1]):
//   file PATH       creates PATH, says "ready" on stdout, then writes 16 bytes at a time to it, for ever
//   thread-file PATH  (wspin-t) the same from a thread it starts; the main thread waits for ever (memory.atomic.wait32)
//   spin            says "ready", then computes for ever (no call)
//   slow            reads stdin a byte at a time, 10 ms apart, each to stdout, until its end
typedef unsigned char u8;
typedef unsigned int u32;
typedef unsigned long long u64;
#define IMPORT(m, n) __attribute__((import_module(m), import_name(n)))
#define P1(n) IMPORT("wasi_snapshot_preview1", n)
typedef struct { const void *buf; u32 len; } ciovec;
P1("fd_write") u32 fd_write(u32 fd, const ciovec *iov, u32 n, u32 *written);
P1("fd_read") u32 fd_read(u32 fd, const ciovec *iov, u32 n, u32 *nread);
P1("poll_oneoff") u32 poll_oneoff(const void *in, void *out, u32 n, u32 *nevents);
P1("path_open") u32 path_open(u32 dirfd, u32 dirflags, const char *path, u32 len, u32 oflags, u64 base, u64 inheriting, u32 fdflags, u32 *fd);
P1("args_sizes_get") u32 args_sizes_get(u32 *argc, u32 *size);
P1("args_get") u32 args_get(char **argv, char *buf);
P1("proc_exit") _Noreturn void proc_exit(u32 code);
#ifdef WASIX
IMPORT("wasix_32v1", "proc_id") u32 proc_id(u32 *pid);
#endif
#ifdef THREADS
IMPORT("wasi", "thread-spawn") int thread_spawn(void *arg);
#endif

static char *argv[8];
static char args[1024];
static u32 argc, size, written, fd;
#ifdef WASIX
static u32 pid;
#endif
static volatile u32 spun;
#ifdef THREADS
static volatile u32 forever;
#endif
static const char *path;
static ciovec iov;

static u32 len(const char *s) { u32 n = 0; while (s[n]) n++; return n; }
static int same(const char *a, const char *b) { while (*a && *a == *b) a++, b++; return *a == *b; }
static void say(const char *s) { iov.buf = s; iov.len = len(s); fd_write(1, &iov, 1, &written); }
static _Noreturn void fail(const char *s) { iov.buf = s; iov.len = len(s); fd_write(2, &iov, 1, &written); proc_exit(2); }

// path relative to the preopened "/" (fd 3), created and truncated (O_CREAT | O_TRUNC), for writing
static void open(void) {
  const char *p = path;
  while (*p == '/') p++;
  if (path_open(3, 1, p, len(p), 1 | 8, 0x40 | 0x1, 0, 0, &fd)) fail("wspin: cannot open the file\n");
}

// a sleep: poll_oneoff of one relative timeout on the monotonic clock (a subscription's 48 bytes: its tag at 8, the
// clock's id at 16, the timeout at 24)
static void nap(u64 ns) {
  static u64 sub[6], ev[4];
  static u32 n;
  ((u8 *)sub)[8] = 0;
  ((u32 *)sub)[4] = 1;
  sub[3] = ns;
  poll_oneoff(sub, ev, 1, &n);
}

static _Noreturn void write_for_ever(void) {
  static const char line[] = "0123456789abcde\n";
  static ciovec w = { line, 16 };
  static u32 n;
  for (;;) if (fd_write(fd, &w, 1, &n)) proc_exit(3);
}

#ifdef THREADS
void wasi_thread_start(int tid, void *arg) {
  (void)tid; (void)arg;
  say("ready\n");
  write_for_ever();
}
#endif

void _start(void) {
  if (args_sizes_get(&argc, &size) || argc > 8 || size > sizeof args || args_get(argv, args)) fail("wspin: its arguments\n");
#ifdef WASIX
  proc_id(&pid);
#endif
  const char *c = argc > 1 ? argv[1] : "";
  if (same(c, "file") && argc > 2) {
    path = argv[2];
    open();
    say("ready\n");
    write_for_ever();
  }
#ifdef THREADS
  if (same(c, "thread-file") && argc > 2) {
    path = argv[2];
    open();
    if (thread_spawn(0) < 0) fail("wspin: thread-spawn\n");
    for (;;) __builtin_wasm_memory_atomic_wait32((int *)&forever, 0, -1);
  }
#endif
  if (same(c, "slow")) {
    static u8 b;
    static ciovec r = { &b, 1 };
    static u32 n;
    for (;;) {
      if (fd_read(0, &r, 1, &n) || !n) proc_exit(0);
      fd_write(1, &r, 1, &written);
      nap(10000000);
    }
  }
  if (same(c, "spin")) {
    say("ready\n");
    for (u32 i = 0;; i++) spun = i;
  }
  fail("wspin: file PATH | thread-file PATH | spin | slow\n");
}
