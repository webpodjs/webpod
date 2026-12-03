// xprobe: wasix-lite's step 1 imports (packages/host-exec/src/wasix-lite.js), called directly (no libc of
// WASIX's yet: libwebpod-wasix is the C group's), one subcommand per behaviour. Built with wasi-sdk 34 by build.sh
// (the module in xprobe.js, base64).
#include <errno.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <wasi/api.h>

#define WX(name) __attribute__((import_module("wasix_32v1"), import_name(#name)))
WX(fd_dup) int32_t wx_fd_dup(int32_t fd, int32_t *ret);
WX(fd_dup2) int32_t wx_fd_dup2(int32_t fd, int32_t min, int32_t cloexec, int32_t *ret);
WX(fd_fdflags_get) int32_t wx_fd_fdflags_get(int32_t fd, uint16_t *ret);
WX(fd_fdflags_set) int32_t wx_fd_fdflags_set(int32_t fd, int32_t flags);
WX(fd_pipe) int32_t wx_fd_pipe(int32_t *r, int32_t *w);
WX(getcwd) int32_t wx_getcwd(char *buf, uint32_t *len);
WX(chdir) int32_t wx_chdir(const char *p, uint32_t n);
WX(proc_id) int32_t wx_proc_id(uint32_t *pid);
WX(proc_parent) int32_t wx_proc_parent(uint32_t pid, uint32_t *ppid);
WX(tty_get) int32_t wx_tty_get(uint8_t *tty);
WX(tty_set) int32_t wx_tty_set(uint8_t *tty);
WX(proc_signals_sizes_get) int32_t wx_proc_signals_sizes_get(uint32_t *n);
WX(proc_signals_get) int32_t wx_proc_signals_get(uint8_t *buf);
WX(callback_signal) void wx_callback_signal(const char *name, uint32_t n);
WX(proc_raise_interval) int32_t wx_proc_raise_interval(int32_t sig, int64_t ns, int32_t repeat);
WX(thread_sleep) int32_t wx_thread_sleep(int64_t ns);
WX(thread_id) int32_t wx_thread_id(uint32_t *tid);
WX(thread_parallelism) int32_t wx_thread_parallelism(uint32_t *n);
WX(proc_fork) int32_t wx_proc_fork(int32_t copy, uint32_t *pid);
WX(sock_open) int32_t wx_sock_open(int32_t af, int32_t type, int32_t proto, int32_t *fd);
WX(stack_checkpoint) int32_t wx_stack_checkpoint(int32_t a, int32_t b);
__attribute__((import_module("wasi_snapshot_preview1"), import_name("proc_raise"))) int32_t wx_proc_raise(int32_t sig);

static int got[64], ngot;
__attribute__((export_name("on_signal"))) void on_signal(int sig) {
  got[ngot++ & 63] = sig;
  if (sig == 15) wx_proc_raise(15); // from the callback: the default action
}
static void handle(void) { wx_callback_signal("on_signal", 9); }
// libwebpod-wasix's protocol: 0 handled, 1 the default action, 2 handled, a wait goes on.
__attribute__((export_name("on_signal_dfl"))) int on_signal_dfl(int sig) {
  got[ngot++ & 63] = sig;
  return sig == 10 ? 0 : sig == 12 ? 2 : 1;
}

static int wait_ret, wait_fd = -1;
static int wr(int fd, const char *s);
// wait's and nap's: says so on stderr, puts a byte into the pipe a restarted read waits on, returns wait_ret.
__attribute__((export_name("on_wait"))) int on_wait(int sig) {
  char m[16];
  got[ngot++ & 63] = sig;
  snprintf(m, sizeof m, "sig %d\n", sig);
  wr(2, m);
  if (wait_fd >= 0) wr(wait_fd, "p");
  return wait_ret;
}

static int wr(int fd, const char *s) {
  __wasi_ciovec_t v = { (const uint8_t *)s, strlen(s) };
  __wasi_size_t n;
  int e = __wasi_fd_write(fd, &v, 1, &n);
  return e ? -e : (int)n;
}
static int rd(int fd, char *b, int len) {
  __wasi_iovec_t v = { (uint8_t *)b, len };
  __wasi_size_t n;
  int e = __wasi_fd_read(fd, &v, 1, &n);
  return e ? -e : (int)n;
}

int main(int argc, char **argv) {
  const char *c = argc > 1 ? argv[1] : "";
  char buf[256];
  if (!strcmp(c, "dup")) {
    int32_t d, d2; uint16_t fl;
    wr(1, "a;");
    printf("dup %d ", wx_fd_dup(1, &d)); fflush(stdout);
    wr(d, "via-dup;");
    printf("dup2 %d %d ", wx_fd_dup2(1, 10, 1, &d2), d2);
    wx_fd_fdflags_get(d2, &fl); printf("cloexec %d ", fl);
    wx_fd_fdflags_get(d, &fl); printf("%d ", fl);
    wx_fd_fdflags_set(d, 1); wx_fd_fdflags_get(d, &fl); printf("%d ", fl); fflush(stdout);
    printf("close %d ", __wasi_fd_close(d)); fflush(stdout);
    printf("write-closed %d ", wr(d, "x"));
    printf("dup-bad %d\n", wx_fd_dup(77, &d));
    return 0;
  }
  if (!strcmp(c, "dup2-stdout")) {
    // fd 1 replaced by a pipe's write end: the program's printf goes into it, and is read back from the read end.
    int32_t r, w, d;
    wx_fd_pipe(&r, &w);
    __wasi_fd_close(1);
    printf("");
    wx_fd_dup2(w, 1, 0, &d);
    __wasi_fd_close(w);
    wr(1, "into the pipe");
    __wasi_fd_close(1);
    int n = rd(r, buf, sizeof buf - 1);
    buf[n > 0 ? n : 0] = 0;
    char out[300];
    snprintf(out, sizeof out, "fd %d read %d [%s] then %d\n", d, n, buf, rd(r, buf, 10));
    wr(2, out);
    return 0;
  }
  if (!strcmp(c, "pipe")) {
    int32_t r, w;
    printf("pipe %d ", wx_fd_pipe(&r, &w));
    printf("write %d ", wr(w, "hello"));
    int n = rd(r, buf, sizeof buf); buf[n > 0 ? n : 0] = 0;
    printf("read %d %s ", n, buf);
    __wasi_fdstat_t st; __wasi_fd_fdstat_get(r, &st);
    printf("type %d ", st.fs_filetype);
    // non-blocking: the empty pipe's read is EAGAIN, a full one's write takes what fits, then EAGAIN.
    __wasi_fd_fdstat_set_flags(r, __WASI_FDFLAGS_NONBLOCK);
    printf("empty %d ", rd(r, buf, 10));
    __wasi_fd_fdstat_set_flags(w, __WASI_FDFLAGS_NONBLOCK);
    static char big[100000];
    memset(big, 'x', sizeof big);
    __wasi_ciovec_t v = { (const uint8_t *)big, sizeof big }; __wasi_size_t k;
    int e = __wasi_fd_write(w, &v, 1, &k);
    printf("full %d %d ", e, (int)k);
    e = __wasi_fd_write(w, &v, 1, &k);
    printf("again %d ", e);
    int total = 0;
    while ((n = rd(r, big, sizeof big)) > 0) total += n;
    printf("drained %d %d ", total, n);
    __wasi_fd_close(w);
    printf("eof %d\n", rd(r, buf, 10));
    return 0;
  }
  if (!strcmp(c, "epipe")) {
    // The reader gone: SIGPIPE (to the callback), and EPIPE.
    int32_t r, w;
    handle();
    wx_fd_pipe(&r, &w);
    __wasi_fd_close(r);
    printf("write %d got %d %d\n", wr(w, "x"), ngot, ngot ? got[0] : 0);
    return 0;
  }
  if (!strcmp(c, "epipe-default")) {
    int32_t r, w;
    wx_fd_pipe(&r, &w);
    __wasi_fd_close(r);
    wr(w, "x");
    printf("not reached\n");
    return 0;
  }
  if (!strcmp(c, "poll")) {
    int32_t r, w;
    wx_fd_pipe(&r, &w);
    struct pollfd p[2] = { { r, POLLIN, 0 }, { w, POLLOUT, 0 } };
    printf("empty %d ", poll(p, 1, 0));
    printf("writable %d %d ", poll(p + 1, 1, 0), p[1].revents & POLLOUT ? 1 : 0);
    wr(w, "abc");
    p[0].revents = 0;
    printf("readable %d %d ", poll(p, 1, 0), p[0].revents & POLLIN ? 1 : 0);
    rd(r, buf, sizeof buf);
    p[0].revents = 0;
    printf("timeout %d ", poll(p, 1, 30));
    __wasi_fd_close(w);
    p[0].revents = 0;
    printf("hangup %d %d\n", poll(p, 1, 1000), p[0].revents & (POLLIN | POLLHUP) ? 1 : 0);
    return 0;
  }
  if (!strcmp(c, "cwd")) {
    uint32_t len = sizeof buf;
    printf("%d %s ", wx_getcwd(buf, &len), buf);
    printf("chdir %d ", wx_chdir("sub", 3));
    len = sizeof buf; wx_getcwd(buf, &len); printf("%s %u ", buf, len);
    printf("up %d ", wx_chdir("../sub/..", 9));
    len = sizeof buf; wx_getcwd(buf, &len); printf("%s ", buf);
    printf("missing %d file %d ", wx_chdir("nope", 4), wx_chdir("file", 4));
    len = 1;
    printf("small %d %u\n", wx_getcwd(buf, &len), len);
    return 0;
  }
  if (!strcmp(c, "ids")) {
    uint32_t pid, ppid, tid, n;
    printf("pid %d %u ", wx_proc_id(&pid), pid);
    printf("ppid %d %u ", wx_proc_parent(pid, &ppid), ppid);
    printf("other %d ", wx_proc_parent(pid + 1, &ppid));
    printf("tid %d %u ", wx_thread_id(&tid), tid);
    wx_thread_parallelism(&n);
    printf("cpus %s\n", n > 0 ? "yes" : "no");
    return 0;
  }
  if (!strcmp(c, "tty")) {
    uint8_t t[24];
    int e = wx_tty_get(t);
    if (e) { printf("tty %d\n", e); return 0; }
    printf("tty %u %u %d%d%d echo %d line %d ", *(uint32_t *)t, *(uint32_t *)(t + 4), t[16], t[17], t[18], t[19], t[20]);
    t[19] = 0; t[20] = 0;
    printf("set %d ", wx_tty_set(t));
    wx_tty_get(t);
    printf("echo %d line %d\n", t[19], t[20]);
    return 0;
  }
  if (!strcmp(c, "signals")) {
    uint32_t n;
    uint8_t d[64];
    wx_proc_signals_sizes_get(&n);
    wx_proc_signals_get(d);
    printf("dispositions %u", n);
    for (uint32_t i = 0; i < n; i++) printf(" %d:%d", d[i * 2], d[i * 2 + 1]);
    handle();
    wx_proc_raise(10);
    wx_proc_raise(17);
    wx_proc_raise(2); // ignored by its parent: not delivered
    printf(" got %d:", ngot);
    for (int i = 0; i < ngot; i++) printf(" %d", got[i]);
    printf("\n");
    fflush(stdout);
    wx_proc_raise(15); // the callback raises it again: the default action
    printf("not reached\n");
    return 0;
  }
  if (!strcmp(c, "returns")) {
    wx_callback_signal("on_signal_dfl", 13);
    wx_proc_raise(10);
    wx_proc_raise(12);
    wx_proc_raise(17); // 1 for SIGCHLD: its default action, nothing
    printf("got %d: %d %d %d\n", ngot, got[0], got[1], got[2]);
    fflush(stdout);
    wx_proc_raise(1); // 1: SIGHUP's default action, the end
    printf("not reached\n");
    return 0;
  }
  if (!strcmp(c, "raise-default")) {
    wx_proc_raise(17); // ignored by default
    printf("after SIGCHLD\n");
    fflush(stdout);
    wx_proc_raise(15);
    printf("not reached\n");
    return 0;
  }
  if (!strcmp(c, "alarm")) {
    handle();
    wx_proc_raise_interval(14, 20000000LL, 0);
    int i = 0;
    for (; i < 200 && !ngot; i++) wx_thread_sleep(5000000LL);
    printf("alarm %d %s ", ngot ? got[0] : 0, i < 200 ? "in time" : "late");
    wx_proc_raise_interval(14, 5000000LL, 1);
    for (i = 0; i < 400 && ngot < 4; i++) wx_thread_sleep(2000000LL);
    wx_proc_raise_interval(14, 0, 0);
    int before = ngot;
    for (i = 0; i < 10; i++) wx_thread_sleep(5000000LL);
    printf("repeat %s stopped %s\n", before >= 4 ? "yes" : "no", ngot == before ? "yes" : "no");
    return 0;
  }
  if (!strcmp(c, "wait") && argc > 3) {
    // A read a signal comes in (from outside, or its timer): the callback answers 0 (EINTR), 2 (the read goes on) or 1
    // (the default action); from stdin, or from a pipe of its own (the callback writes a byte into it).
    int32_t r = 0, w;
    wait_ret = !strcmp(argv[2], "eintr") ? 0 : !strcmp(argv[2], "restart") ? 2 : 1;
    if (!strcmp(argv[3], "pipe")) { wx_fd_pipe(&r, &w); wait_fd = w; }
    wx_callback_signal("on_wait", 7);
    if (argc > 4) wx_proc_raise_interval(atoi(argv[4]), 100000000LL, 0);
    wr(1, "ready\n");
    int n = rd(r, buf, sizeof buf);
    printf("read %d got %d %d\n", n, ngot, ngot ? got[0] : 0);
    return 0;
  }
  if (!strcmp(c, "nap") && argc > 2) {
    // A sleep a signal ends: thread_sleep, or poll_oneoff's clock (nanosleep's).
    wx_callback_signal("on_wait", 7);
    if (argc > 3) wx_proc_raise_interval(atoi(argv[3]), 100000000LL, 0);
    wr(1, "ready\n");
    int e;
    if (!strcmp(argv[2], "thread")) e = wx_thread_sleep(20000000000LL);
    else {
      __wasi_subscription_t sub = { .u = { .tag = __WASI_EVENTTYPE_CLOCK, .u = { .clock = { .id = __WASI_CLOCKID_MONOTONIC, .timeout = 20000000000ULL } } } };
      __wasi_event_t ev; __wasi_size_t k;
      e = __wasi_poll_oneoff(&sub, &ev, 1, &k);
    }
    printf("%s %d got %d %d\n", argv[2], e, ngot, ngot ? got[0] : 0);
    return 0;
  }
  if (!strcmp(c, "stubs")) {
    uint32_t pid; int32_t fd;
    printf("fork %d sock %d\n", wx_proc_fork(1, &pid), wx_sock_open(1, 1, 0, &fd));
    return 0;
  }
  if (!strcmp(c, "trap")) {
    wx_stack_checkpoint(0, 0);
    printf("not reached\n");
    return 0;
  }
  fprintf(stderr, "xprobe: unknown %s\n", c);
  return 2;
}
