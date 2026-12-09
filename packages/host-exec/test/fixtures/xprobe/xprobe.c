// xprobe: wasix-lite's step 1 imports (packages/host-exec/src/wasix-lite.js), called directly (no libc of
// WASIX's yet: libwebpod-wasix is the C group's), one subcommand per behaviour. Built with wasi-sdk 34 by build.sh
// (the module in xprobe.js, base64).
#include <errno.h>
#include <fcntl.h>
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
// stage 2: __wasi_proc_spawn_fd_op_t, 56 bytes
struct fdop {
  uint8_t cmd; uint32_t fd; uint32_t src_fd; const char *path; uint32_t path_len; uint32_t dirflags; uint16_t oflags;
  uint64_t rights; uint64_t inheriting; uint16_t fdflags; uint16_t fdflagsext;
} __attribute__((aligned(8)));
_Static_assert(sizeof(struct fdop) == 56, "fdop");
_Static_assert(__builtin_offsetof(struct fdop, rights) == 32, "fdop rights");
_Static_assert(__builtin_offsetof(struct fdop, fdflags) == 48, "fdop fdflags");
// (the import's ABI: strings as pointer and length)
WX(proc_spawn3) int32_t wx_proc_spawn3(const char *name, uint32_t name_len, const char **args, uint32_t nargs, const char **envs, uint32_t nenvs, const struct fdop *ops, uint32_t nops, const uint8_t *sigs, uint32_t nsigs, int32_t search, const char *path, uint32_t path_len, uint32_t *pid);
WX(proc_join) int32_t wx_proc_join(uint8_t *pid, uint32_t flags, uint8_t *status);
WX(proc_signal) int32_t wx_proc_signal(uint32_t pid, int32_t sig);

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
// After its "ready": a signal its parent sent then that came before the wait began (handled at that write's return,
// on a loaded machine) leaves the wait nothing to end it, natively too. Said ("early", exit 3), for the parent to try
// again; otherwise false.
static int early(void) { return ngot ? (wr(1, "early\n"), 1) : 0; }
// wait's and nap's: says so on stderr, puts a byte into the pipe a restarted read waits on, returns wait_ret.
__attribute__((export_name("on_wait"))) int on_wait(int sig) {
  char m[16];
  got[ngot++ & 63] = sig;
  snprintf(m, sizeof m, "sig %d\n", sig);
  wr(2, m);
  if (wait_fd >= 0) wr(wait_fd, "p");
  // (SIGCHLD as with SA_RESTART: spawn's join goes on)
  return sig == 17 ? 2 : wait_ret;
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

// spawn <options> <program> [args...]: a child with proc_spawn3, its fds as the options say (comma-separated: in=pipe,
// in=null, in=file:P, out=pipe, out=big, out=null, out=file:P, err=out, err=pipe, cwd=D, ign=N, env=K=V, search,
// nohang, kill=N, any, alarm: a SIGALRM to its callback in the join, EINTR), what it wrote to the pipes, its end
// (proc_join), and a join again (ECHILD).
static int opt(const char *opts, const char *name, char *val, int n) {
  size_t k = strlen(name);
  for (const char *p = opts; *p; ) {
    const char *e = strchr(p, ',');
    size_t len = e ? (size_t)(e - p) : strlen(p);
    if (len >= k && !strncmp(p, name, k) && (len == k || p[k] == '=')) {
      if (val) { size_t m = len > k ? len - k - 1 : 0; if (m >= (size_t)n) m = n - 1; memcpy(val, p + k + 1, m); val[m] = 0; }
      return 1;
    }
    p += len + (e ? 1 : 0);
  }
  return 0;
}
static void show(const char *label, char *b, int n) {
  for (int i = 0; i < n; i++) if (b[i] == '\n') b[i] = '|';
  printf("%s: %.*s\n", label, n, b);
}
static int readall(int fd, char *b, int max) {
  int got = 0, n;
  while ((n = rd(fd, b + got, max - got)) > 0) got += n;
  return got;
}
static int run_spawn(int argc, char **argv) {
  const char *o = argv[2];
  char v[256], path_in[256], path_out[256];
  struct fdop ops[16];
  int nops = 0;
  int32_t in_r = -1, in_w = -1, out_r = -1, out_w = -1, err_r = -1, err_w = -1;
  memset(ops, 0, sizeof ops);
#define OP(c, f, s) (ops[nops].cmd = (c), ops[nops].fd = (f), ops[nops].src_fd = (s), &ops[nops++])
  if (opt(o, "in", v, sizeof v)) {
    if (!strcmp(v, "pipe")) { wx_fd_pipe(&in_r, &in_w); wx_fd_fdflags_set(in_w, 1); OP(1, 0, in_r); OP(0, in_r, 0); }
    else if (!strcmp(v, "null")) OP(0, 0, 0);
    else if (!strncmp(v, "file:", 5)) { strcpy(path_in, v + 5); struct fdop *x = OP(2, 0, 0); x->path = path_in; x->path_len = strlen(path_in); x->dirflags = 1; x->rights = 0x2 | 0x4; }
  }
  if (opt(o, "out", v, sizeof v)) {
    if (!strcmp(v, "pipe") || !strcmp(v, "big")) { wx_fd_pipe(&out_r, &out_w); wx_fd_fdflags_set(out_r, 1); OP(1, 1, out_w); OP(0, out_w, 0); }
    else if (!strcmp(v, "null")) { struct fdop *x = OP(2, 1, 0); x->path = "/dev/null"; x->path_len = 9; x->rights = 0x40; }
    else if (!strncmp(v, "file:", 5)) { strcpy(path_out, v + 5); struct fdop *x = OP(2, 1, 0); x->path = path_out; x->path_len = strlen(path_out); x->dirflags = 1; x->oflags = 1 | 8; x->rights = 0x40; }
  }
  if (opt(o, "err", v, sizeof v)) {
    if (!strcmp(v, "out")) OP(1, 2, 1);
    else if (!strcmp(v, "pipe")) { wx_fd_pipe(&err_r, &err_w); wx_fd_fdflags_set(err_r, 1); OP(1, 2, err_w); OP(0, err_w, 0); }
  }
  static char cwd[256];
  if (opt(o, "cwd", cwd, sizeof cwd)) { struct fdop *x = OP(3, 0, 0); x->path = cwd; x->path_len = strlen(cwd); }
  uint8_t sigs[8];
  int nsigs = 0;
  if (opt(o, "ign", v, sizeof v)) { sigs[0] = atoi(v); sigs[1] = 1; nsigs = 1; }
  static char envv[256];
  const char *envs[1] = { envv };
  int nenvs = opt(o, "env", envv, sizeof envv) ? 1 : 0;
  const char *args[32];
  int nargs = 0;
  for (int i = 3; i < argc && nargs < 31; i++) args[nargs++] = argv[i];
  uint32_t pid = 0;
  const char *path = getenv("PATH");
  if (!path) path = "";
  int e = wx_proc_spawn3(argv[3], strlen(argv[3]), args, nargs, nenvs ? envs : 0, nenvs, ops, nops, sigs, nsigs, opt(o, "search", 0, 0), path, strlen(path), &pid);
  printf("spawn %d\n", e);
  fflush(stdout);
  if (e) return 0;
  // its ends are the child's now
  if (in_r >= 0) __wasi_fd_close(in_r);
  if (out_w >= 0) __wasi_fd_close(out_w);
  if (err_w >= 0) __wasi_fd_close(err_w);
  if (in_w >= 0) { wr(in_w, "hello from the parent\n"); __wasi_fd_close(in_w); }
  uint8_t opid[8], st[8];
  if (opt(o, "nohang", 0, 0) || opt(o, "out", v, sizeof v) && !strcmp(v, "big")) {
    wx_thread_sleep(300000000LL);
    memset(opid, 0, 8); opid[0] = 1; memcpy(opid + 4, &pid, 4);
    e = wx_proc_join(opid, 1, st);
    printf("nohang %d %d\n", e, st[0]);
    fflush(stdout);
  }
  if (opt(o, "kill", v, sizeof v)) { printf("signal %d\n", wx_proc_signal(pid, atoi(v))); fflush(stdout); }
  static char b[1 << 22];
  if (out_r >= 0) {
    int n = readall(out_r, b, sizeof b);
    if (opt(o, "out", v, sizeof v) && !strcmp(v, "big")) printf("out bytes %d\n", n); else show("out", b, n);
  }
  if (err_r >= 0) show("err", b, readall(err_r, b, sizeof b));
  memset(opid, 0, 8);
  if (!opt(o, "any", 0, 0)) { opid[0] = 1; memcpy(opid + 4, &pid, 4); }
  memset(st, 0, 8);
  if (opt(o, "alarm", 0, 0)) {
    wx_callback_signal("on_wait", 7);
    wx_proc_raise_interval(14, 100000000LL, 0);
    uint8_t keep[8];
    memcpy(keep, opid, 8);
    while ((e = wx_proc_join(opid, 0, st)) == 27) { printf("join eintr\n"); fflush(stdout); memcpy(opid, keep, 8); }
  } else e = wx_proc_join(opid, 0, st);
  uint32_t got;
  memcpy(&got, opid + 4, 4);
  uint16_t code;
  memcpy(&code, st + 2, 2);
  if (st[0] == 2) printf("joined %d %s signal %d\n", e, got == pid ? "it" : "another", st[4]);
  else printf("joined %d %s exit %d\n", e, got == pid ? "it" : "another", code);
  memset(opid, 0, 8);
  printf("again %d\n", wx_proc_join(opid, 0, st));
  return 0;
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
    if (early()) return 3;
    int n = rd(r, buf, sizeof buf);
    printf("read %d got %d %d\n", n, ngot, ngot ? got[0] : 0);
    return 0;
  }
  if (!strcmp(c, "nap") && argc > 2) {
    // A sleep a signal ends: thread_sleep, or poll_oneoff's clock (nanosleep's).
    wx_callback_signal("on_wait", 7);
    if (argc > 3) wx_proc_raise_interval(atoi(argv[3]), 100000000LL, 0);
    wr(1, "ready\n");
    if (early()) return 3;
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
  if (!strcmp(c, "mode")) {
    // the permission bits in filestat's padding (at 20: 0x80000000 | st_mode & 07777), fd_filestat_get's of each path
    for (int i = 2; i < argc; i++) {
      int fd = open(argv[i], O_RDONLY);
      __wasi_filestat_t st;
      memset(&st, 0xff, sizeof st);
      int e = fd < 0 ? -1 : __wasi_fd_filestat_get(fd, &st);
      uint32_t m;
      memcpy(&m, (char *)&st + 20, 4);
      printf("%s %d %o %d %d\n", argv[i], e, m & 07777, !!(m & 0x80000000u), ((unsigned char *)&st)[17] | ((unsigned char *)&st)[18] | ((unsigned char *)&st)[19]);
      if (fd >= 0) close(fd);
    }
    return 0;
  }
  if (!strcmp(c, "spawn") && argc > 3) return run_spawn(argc, argv);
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
