/* wxprobe: a C test program of wasix-lite's first step (docs/design/wasix-lite.md §7: file descriptors, pipes,
 * poll, the working directory, the process's ids, signals), built from this one source for wasm32-wasip1 with wasi-sdk
 * 34 and libwebpod-wasix (scripts/tools/common: build.sh here) and for this machine (cc): each subcommand prints the
 * same lines and ends the same way (exit status, or the signal it dies of) on both, which is what the harness checks.
 *   wxprobe <subcommand>   dup, dup2, dup3, fcntl, pipe, pipe2, pipe-full, poll, cwd, ids, signal, sigaction,
 *                          sigmask, alarm, itimer: print, exit 0;
 *                          resethand (dies of SIGUSR2), sigpipe (dies of SIGPIPE), term (dies of SIGTERM),
 *                          ignored (exit 0: what the parent ignored stays ignored; run with SIGINT ignored)
 *   step 2 (processes):    spawn, spawn-pipe, spawn-stdin, spawn-stderr, spawn-open, spawn-cwd, spawn-env,
 *                          spawn-exit, spawn-notfound, wait-any, wait-nohang, kill-child, spawn-sigdisp: children of
 *                          wxprobe itself (WXPROBE_SELF, else argv[0]: its child-* subcommands); system, popen: of
 *                          /bin/sh. Print, exit 0.
 *   step 3 (sockets):      sock-tcp, sock-nonblock, sock-refused, sock-udp, sock-resolve, sock-opts, sock-errors,
 *                          sock-child, sock-bulk (children of wxprobe's as peers: child-sock-client, child-sock-echo),
 *                          sock-unix: over the loopback (127.0.0.1, ports of the system's) and in the directory; print,
 *                          exit 0; sock-sigpipe (dies of SIGPIPE).
 *   mode bits:             mode: stat, lstat, fstat and access of files its caller made (wx-mode-*: t_mode).
 *   mmap:                  mman: anonymous, private and shared mappings, msync and munmap (webpod-wasix-mman.c).
 * Errors are printed by name (WASI's errno numbers are not Linux's). It runs in a directory of its own (it writes
 * files there: wx-*). */
#define _GNU_SOURCE
#ifdef __wasi__
#define _WASI_EMULATED_MMAN /* (sys/mman.h: libwebpod-wasix's mmap) */
#endif
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <stddef.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static const char *ename(int e) {
  switch (e) {
    case 0: return "0";
    case EBADF: return "EBADF";
    case EINVAL: return "EINVAL";
    case ENOENT: return "ENOENT";
    case ENOTDIR: return "ENOTDIR";
    case EPIPE: return "EPIPE";
    case EAGAIN: return "EAGAIN";
    case EINTR: return "EINTR";
    case EEXIST: return "EEXIST";
    case ESRCH: return "ESRCH";
    case EMFILE: return "EMFILE";
    case ECHILD: return "ECHILD";
    case ENOEXEC: return "ENOEXEC";
    case EACCES: return "EACCES";
    case EINPROGRESS: return "EINPROGRESS";
    case EALREADY: return "EALREADY";
    case EISCONN: return "EISCONN";
    case ENOTCONN: return "ENOTCONN";
    case ECONNREFUSED: return "ECONNREFUSED";
    case ECONNRESET: return "ECONNRESET";
    case EADDRINUSE: return "EADDRINUSE";
    case EADDRNOTAVAIL: return "EADDRNOTAVAIL";
    case EAFNOSUPPORT: return "EAFNOSUPPORT";
    case EPROTONOSUPPORT: return "EPROTONOSUPPORT";
    case EOPNOTSUPP: return "EOPNOTSUPP";
    case ENOPROTOOPT: return "ENOPROTOOPT";
    case ENOTSOCK: return "ENOTSOCK";
    case EDESTADDRREQ: return "EDESTADDRREQ";
    case ETIMEDOUT: return "ETIMEDOUT";
    case ENETUNREACH: return "ENETUNREACH";
    case EFAULT: return "EFAULT";
    case ENOMEM: return "ENOMEM";
    default: return "E?";
  }
}
#define SHOW(label, expr) do { errno = 0; long r_ = (long)(expr); printf("%s: %ld %s\n", label, r_, r_ < 0 ? ename(errno) : ""); } while (0)
#define SAY(...) do { printf(__VA_ARGS__); fflush(stdout); } while (0)

static char *slurp(const char *path) {
  static char buf[4096];
  int fd = open(path, O_RDONLY);
  if (fd < 0) return "<none>";
  ssize_t n = read(fd, buf, sizeof buf - 1);
  close(fd);
  buf[n < 0 ? 0 : n] = 0;
  return buf;
}
static int fresh(const char *path) { return open(path, O_RDWR | O_CREAT | O_TRUNC, 0644); }
static int cloexec(int fd) { return fcntl(fd, F_GETFD) & FD_CLOEXEC ? 1 : 0; }

static int t_dup(void) {
  int fd = fresh("wx-dup");
  int d = dup(fd);
  SAY("dup is another fd: %d\n", d >= 0 && d != fd);
  write(fd, "ab", 2);
  write(d, "cd", 2);
  SAY("one offset: %ld\n", (long)lseek(fd, 0, SEEK_CUR));
  close(fd);
  write(d, "ef", 2);
  close(d);
  SAY("file: %s\n", slurp("wx-dup"));
  SHOW("dup of a closed fd", dup(fd));
  SAY("dup's flag: %d\n", (d = dup(open("wx-dup", O_RDONLY))) >= 0 ? cloexec(d) : -1);
  return 0;
}

static int t_dup2(void) {
  int fd = fresh("wx-dup2");
  SHOW("dup2 to 10", dup2(fd, 10));
  write(10, "x", 1);
  SHOW("dup2 onto itself", dup2(fd, fd) == fd);
  int other = fresh("wx-other");
  SHOW("dup2 onto an open fd", dup2(fd, other) == other);
  write(other, "y", 1);
  SHOW("dup2 of a closed fd", dup2(99, 12));
  SHOW("dup2 to a negative fd", dup2(fd, -1));
  /* stdout to the file and back (what 2>&1 and > file do in a program) */
  fflush(stdout);
  int saved = dup(1);
  dup2(fd, 1);
  printf("z");
  fflush(stdout);
  dup2(saved, 1);
  close(saved);
  SAY("file: %s\n", slurp("wx-dup2"));
  SAY("other: %s\n", slurp("wx-other"));
  return 0;
}

static int t_dup3(void) {
  int fd = fresh("wx-dup3");
  SHOW("dup3 onto itself", dup3(fd, fd, 0));
  SHOW("dup3 bad flags", dup3(fd, 11, 0x1234));
  SHOW("dup3 to 11", dup3(fd, 11, 0));
  SAY("11's cloexec: %d\n", cloexec(11));
  SHOW("dup3 to 12 cloexec", dup3(fd, 12, O_CLOEXEC));
  SAY("12's cloexec: %d\n", cloexec(12));
  return 0;
}

static int t_fcntl(void) {
  int fd = fresh("wx-fcntl");
  SAY("a new fd's cloexec: %d\n", cloexec(fd));
  SHOW("F_SETFD FD_CLOEXEC", fcntl(fd, F_SETFD, FD_CLOEXEC));
  SAY("after: %d\n", cloexec(fd));
  SHOW("F_SETFD 0", fcntl(fd, F_SETFD, 0));
  SAY("after: %d\n", cloexec(fd));
  int a = fcntl(fd, F_DUPFD, 20);
  SAY("F_DUPFD 20: >= 20 %d, cloexec %d\n", a >= 20, cloexec(a));
  int b = fcntl(fd, F_DUPFD, 20);
  SAY("again: above the first %d\n", b > a);
  int c = fcntl(fd, F_DUPFD_CLOEXEC, 30);
  SAY("F_DUPFD_CLOEXEC 30: >= 30 %d, cloexec %d\n", c >= 30, cloexec(c));
  SHOW("F_DUPFD -1", fcntl(fd, F_DUPFD, -1));
  SHOW("F_GETFD of a closed fd", fcntl(98, F_GETFD));
  int r = open("wx-fcntl", O_RDONLY);
  SAY("F_GETFL O_RDONLY: %d, O_RDWR: %d\n", (fcntl(r, F_GETFL) & O_ACCMODE) == O_RDONLY, (fcntl(fd, F_GETFL) & O_ACCMODE) == O_RDWR);
  SHOW("F_SETFL O_APPEND", fcntl(fd, F_SETFL, O_APPEND));
  SAY("F_GETFL has O_APPEND: %d\n", !!(fcntl(fd, F_GETFL) & O_APPEND));
  return 0;
}

static int t_pipe(void) {
  int p[2];
  SHOW("pipe", pipe(p));
  SAY("two fds: %d, cloexec %d %d\n", p[0] >= 0 && p[1] >= 0 && p[0] != p[1], cloexec(p[0]), cloexec(p[1]));
  SHOW("write", write(p[1], "hello", 5));
  char buf[16] = {0};
  SHOW("read", read(p[0], buf, sizeof buf));
  SAY("got: %s\n", buf);
  write(p[1], "a", 1);
  write(p[1], "bc", 2);
  memset(buf, 0, sizeof buf);
  SHOW("read both", read(p[0], buf, sizeof buf));
  SAY("got: %s\n", buf);
  SHOW("close the write end", close(p[1]));
  SHOW("read at the end", read(p[0], buf, sizeof buf));
  int q[2];
  pipe(q);
  close(q[0]);
  signal(SIGPIPE, SIG_IGN);
  SHOW("write with no reader", write(q[1], "x", 1));
  /* a pipe's end is a file descriptor as any: dup, dup2 */
  int r[2];
  pipe(r);
  int w2 = dup(r[1]);
  close(r[1]);
  write(w2, "dup'd", 5);
  close(w2);
  memset(buf, 0, sizeof buf);
  SHOW("read from a dup'd end", read(r[0], buf, sizeof buf));
  SAY("got: %s\n", buf);
  SHOW("then the end", read(r[0], buf, sizeof buf));
  return 0;
}

static int t_pipe2(void) {
  int p[2];
  SHOW("pipe2 O_CLOEXEC", pipe2(p, O_CLOEXEC));
  SAY("cloexec: %d %d\n", cloexec(p[0]), cloexec(p[1]));
  int q[2];
  SHOW("pipe2 O_NONBLOCK", pipe2(q, O_NONBLOCK));
  SAY("O_NONBLOCK: %d %d\n", !!(fcntl(q[0], F_GETFL) & O_NONBLOCK), !!(fcntl(q[1], F_GETFL) & O_NONBLOCK));
  char c;
  SHOW("read of an empty pipe", read(q[0], &c, 1));
  int z[2];
  SHOW("pipe2 bad flags", pipe2(z, 0x1));
  return 0;
}

/* A full pipe: a non-blocking write takes what fits (a Linux pipe's 64 KiB), then EAGAIN. */
static int t_pipe_full(void) {
  int p[2];
  pipe2(p, O_NONBLOCK);
  static char big[100000];
  memset(big, 'x', sizeof big);
  ssize_t n = write(p[1], big, sizeof big);
  SAY("took some, at most 64 KiB: %d\n", n > 0 && n <= 65536);
  SHOW("then", write(p[1], big, 10));
  static char back[100000];
  ssize_t got = 0, r;
  while ((r = read(p[0], back + got, sizeof back - got)) > 0) got += r;
  SAY("read back all: %d\n", got == n);
  SHOW("then the empty pipe", read(p[0], back, 1));
  /* PIPE_BUF (4096): a write of at most that much goes in whole or not at all */
  SHOW("4096 into the empty pipe", write(p[1], big, 4096));
  return 0;
}

static void show_revents(const char *label, short re) {
  SAY("%s:%s%s%s%s%s%s\n", label, re & POLLIN ? " POLLIN" : "", re & POLLOUT ? " POLLOUT" : "", re & POLLHUP ? " POLLHUP" : "",
      re & POLLERR ? " POLLERR" : "", re & POLLNVAL ? " POLLNVAL" : "", re ? "" : " none");
}

static int t_poll(void) {
  int p[2];
  pipe(p);
  struct pollfd f[2] = {{p[0], POLLIN, 0}, {p[1], POLLOUT, 0}};
  SHOW("poll: ready", poll(f, 2, 0));
  show_revents("read end, empty", f[0].revents);
  show_revents("write end", f[1].revents);
  write(p[1], "x", 1);
  SHOW("poll: ready", poll(f, 1, 0));
  show_revents("read end, a byte", f[0].revents);
  char c;
  read(p[0], &c, 1);
  struct timespec t0, t1;
  clock_gettime(CLOCK_MONOTONIC, &t0);
  SHOW("poll an empty pipe for 200 ms", poll(f, 1, 200));
  clock_gettime(CLOCK_MONOTONIC, &t1);
  long ms = (t1.tv_sec - t0.tv_sec) * 1000 + (t1.tv_nsec - t0.tv_nsec) / 1000000;
  SAY("waited about that: %d\n", ms >= 150 && ms < 2000);
  write(p[1], "y", 1);
  close(p[1]);
  SHOW("poll: ready", poll(f, 1, 0));
  show_revents("read end, a byte, no writer", f[0].revents);
  read(p[0], &c, 1);
  SHOW("poll: ready", poll(f, 1, 0));
  show_revents("read end, empty, no writer", f[0].revents);
  int q[2];
  pipe(q);
  close(q[0]);
  struct pollfd g = {q[1], POLLOUT, 0};
  SHOW("poll: ready", poll(&g, 1, 0));
  show_revents("write end, no reader", g.revents);
  struct pollfd h = {97, POLLIN, 0};
  SHOW("poll: ready", poll(&h, 1, 0));
  show_revents("a closed fd", h.revents);
  return 0;
}

static int t_cwd(void) {
  char start[512], now[512];
  getcwd(start, sizeof start);
  SAY("starts in PWD: %d\n", getenv("PWD") && !strcmp(start, getenv("PWD")));
  mkdir("wx-sub", 0755);
  SHOW("chdir wx-sub", chdir("wx-sub"));
  getcwd(now, sizeof now);
  SAY("getcwd: <start>%s\n", now + strlen(start));
  int fd = open("wx-here", O_WRONLY | O_CREAT | O_TRUNC, 0644);
  write(fd, "here", 4);
  close(fd);
  char path[600];
  snprintf(path, sizeof path, "%s/wx-sub/wx-here", start);
  SAY("a relative path is the new cwd's: %s\n", slurp(path));
  SHOW("chdir ..", chdir(".."));
  getcwd(now, sizeof now);
  SAY("getcwd: <start>%s\n", now + strlen(start));
  SHOW("chdir to nothing", chdir("wx-none"));
  SHOW("chdir to a file", chdir("wx-sub/wx-here"));
  getcwd(now, sizeof now);
  SAY("still: <start>%s\n", now + strlen(start));
  SHOW("chdir absolute", chdir(path) == 0 ? -1 : 0);
  snprintf(path, sizeof path, "%s/wx-sub", start);
  SHOW("chdir absolute", chdir(path));
  getcwd(now, sizeof now);
  SAY("getcwd: <start>%s\n", now + strlen(start));
  return 0;
}

static int t_ids(void) {
  pid_t pid = getpid(), ppid = getppid();
  SAY("pid > 0: %d, ppid > 0: %d, different: %d, the same again: %d\n", pid > 0, ppid > 0, pid != ppid, getpid() == pid);
  const char *want = getenv("WXPROBE_PPID");
  if (want) SAY("ppid is the parent's: %d\n", atoi(want) == ppid);
  SHOW("kill 0 to itself", kill(pid, 0));
  return 0;
}

static volatile int hits[65];
static volatile int masked_in_handler;
static void count(int sig) {
  hits[sig]++;
  sigset_t cur;
  sigprocmask(SIG_BLOCK, NULL, &cur);
  masked_in_handler = sigismember(&cur, sig) * 1 + sigismember(&cur, SIGUSR2) * 2;
}
static volatile int info_sig;
static void with_info(int sig, siginfo_t *si, void *uc) {
  (void)uc;
  info_sig = sig == si->si_signo ? sig : -1;
}

static int t_signal(void) {
  SAY("signal: SIG_DFL before %d\n", signal(SIGUSR1, count) == SIG_DFL);
  raise(SIGUSR1);
  SAY("raise: ran %d\n", hits[SIGUSR1]);
  kill(getpid(), SIGUSR1);
  SAY("kill to its pid: ran %d\n", hits[SIGUSR1]);
  SAY("signal SIG_IGN: the handler before %d\n", signal(SIGUSR1, SIG_IGN) == count);
  raise(SIGUSR1);
  SAY("ignored: ran %d\n", hits[SIGUSR1]);
  signal(SIGUSR1, SIG_DFL);
  raise(SIGCHLD);
  raise(SIGWINCH);
  SAY("SIGCHLD and SIGWINCH by default: nothing\n");
  errno = 0;
  int err = signal(SIGKILL, count) == SIG_ERR;
  SAY("signal SIGKILL: SIG_ERR %d %s\n", err, ename(errno));
  SHOW("raise 0", raise(0));
  SHOW("raise 99", raise(99));
  SHOW("kill bad signal", kill(getpid(), 99));
  return 0;
}

static int t_sigaction(void) {
  struct sigaction a, old;
  memset(&a, 0, sizeof a);
  a.sa_handler = count;
  sigemptyset(&a.sa_mask);
  sigaddset(&a.sa_mask, SIGUSR2);
  SHOW("sigaction SIGUSR1", sigaction(SIGUSR1, &a, &old));
  SAY("old: SIG_DFL %d\n", old.sa_handler == SIG_DFL);
  raise(SIGUSR1);
  SAY("ran %d; in the handler: itself blocked %d, sa_mask's SIGUSR2 blocked %d\n", hits[SIGUSR1], masked_in_handler & 1, !!(masked_in_handler & 2));
  a.sa_flags = SA_NODEFER;
  sigemptyset(&a.sa_mask);
  sigaction(SIGUSR1, &a, NULL);
  raise(SIGUSR1);
  SAY("SA_NODEFER: ran %d, itself blocked %d\n", hits[SIGUSR1], masked_in_handler & 1);
  sigaction(SIGUSR1, NULL, &old);
  SAY("query: the handler %d, SA_NODEFER %d\n", old.sa_handler == count, !!(old.sa_flags & SA_NODEFER));
  memset(&a, 0, sizeof a);
  a.sa_sigaction = with_info;
  a.sa_flags = SA_SIGINFO;
  sigaction(SIGUSR2, &a, NULL);
  kill(getpid(), SIGUSR2);
  SAY("SA_SIGINFO: si_signo %d\n", info_sig);
  SHOW("sigaction SIGKILL", sigaction(SIGKILL, &a, NULL));
  SHOW("sigaction SIGSTOP", sigaction(SIGSTOP, &a, NULL));
  SHOW("sigaction 0", sigaction(0, &a, NULL));
  SHOW("query SIGKILL", sigaction(SIGKILL, NULL, &old));
  sigset_t s;
  sigemptyset(&s);
  SAY("sets: empty has SIGINT %d; ", sigismember(&s, SIGINT));
  sigaddset(&s, SIGINT);
  sigaddset(&s, 64);
  SAY("added %d %d; ", sigismember(&s, SIGINT), sigismember(&s, 64));
  sigdelset(&s, SIGINT);
  SAY("deleted %d; ", sigismember(&s, SIGINT));
  sigfillset(&s);
  SAY("full %d %d\n", sigismember(&s, SIGHUP), sigismember(&s, SIGTERM));
  SHOW("sigaddset 0", sigaddset(&s, 0));
  return 0;
}

static int t_sigmask(void) {
  signal(SIGUSR1, count);
  sigset_t s, old, pend;
  sigemptyset(&s);
  sigaddset(&s, SIGUSR1);
  SHOW("block SIGUSR1", sigprocmask(SIG_BLOCK, &s, &old));
  SAY("it was not: %d\n", sigismember(&old, SIGUSR1));
  raise(SIGUSR1);
  raise(SIGUSR1);
  SAY("blocked: ran %d\n", hits[SIGUSR1]);
  sigpending(&pend);
  SAY("pending: %d\n", sigismember(&pend, SIGUSR1));
  SAY("unblock\n");
  sigprocmask(SIG_UNBLOCK, &s, NULL);
  SAY("after: ran %d (once: a signal held twice is one)\n", hits[SIGUSR1]);
  sigpending(&pend);
  SAY("pending: %d\n", sigismember(&pend, SIGUSR1));
  sigfillset(&s);
  sigprocmask(SIG_SETMASK, &s, NULL);
  sigprocmask(SIG_SETMASK, NULL, &old);
  SAY("SIGKILL and SIGSTOP cannot be blocked: %d %d; SIGTERM is: %d\n", sigismember(&old, SIGKILL), sigismember(&old, SIGSTOP), sigismember(&old, SIGTERM));
  sigemptyset(&s);
  sigprocmask(SIG_SETMASK, &s, NULL);
  SHOW("sigprocmask bad how", sigprocmask(99, &s, NULL));
  /* held, then ignored: discarded */
  sigaddset(&s, SIGUSR2);
  sigprocmask(SIG_BLOCK, &s, NULL);
  raise(SIGUSR2);
  signal(SIGUSR2, SIG_IGN);
  sigpending(&pend);
  SAY("held then ignored: pending %d\n", sigismember(&pend, SIGUSR2));
  sigprocmask(SIG_UNBLOCK, &s, NULL);
  SAY("survived\n");
  return 0;
}

static volatile int alarms;
static void on_alarm(int sig) { (void)sig; alarms++; }
static int sleep_until(volatile int *flag, int want, int max_ms) {
  int interrupted = 0;
  for (int i = 0; i < max_ms / 20 && *flag < want; i++) {
    struct timespec t = {0, 20 * 1000000};
    if (nanosleep(&t, NULL) < 0 && errno == EINTR) interrupted++;
  }
  return interrupted;
}

static int t_alarm(void) {
  SHOW("alarm 5 (none before)", alarm(5));
  SHOW("alarm 3 (5 left)", alarm(3));
  SHOW("alarm 0 (3 left)", alarm(0));
  SHOW("alarm 0 (none)", alarm(0));
  struct sigaction a;
  memset(&a, 0, sizeof a);
  a.sa_handler = on_alarm;
  sigaction(SIGALRM, &a, NULL);
  alarm(1);
  int interrupted = sleep_until(&alarms, 1, 3000);
  SAY("fired: %d, it interrupted a sleep (EINTR): %d\n", alarms, interrupted > 0);
  return 0;
}

static int t_itimer(void) {
  signal(SIGALRM, on_alarm);
  struct itimerval v = {{0, 100000}, {0, 100000}}, g;
  SHOW("setitimer every 100 ms", setitimer(ITIMER_REAL, &v, NULL));
  getitimer(ITIMER_REAL, &g);
  SAY("getitimer: left (0, 100 ms] %d, interval 100 ms %d\n", (g.it_value.tv_sec == 0 && g.it_value.tv_usec > 0 && g.it_value.tv_usec <= 100000), g.it_interval.tv_usec == 100000);
  sleep_until(&alarms, 3, 3000);
  SAY("fired 3 times or more: %d\n", alarms >= 3);
  struct itimerval off = {{0, 0}, {0, 0}};
  SHOW("cancel", setitimer(ITIMER_REAL, &off, &g));
  SAY("it was on: %d\n", g.it_value.tv_usec > 0 || g.it_value.tv_sec > 0);
  int now = alarms;
  struct timespec t = {0, 300 * 1000000};
  nanosleep(&t, NULL);
  SAY("then none: %d\n", alarms == now);
  getitimer(ITIMER_REAL, &g);
  SAY("getitimer: off %d\n", g.it_value.tv_sec == 0 && g.it_value.tv_usec == 0);
  return 0;
}

static int t_resethand(void) {
  struct sigaction a;
  memset(&a, 0, sizeof a);
  a.sa_handler = count;
  a.sa_flags = SA_RESETHAND;
  sigaction(SIGUSR2, &a, NULL);
  raise(SIGUSR2);
  SAY("once: ran %d\n", hits[SIGUSR2]);
  struct sigaction now;
  sigaction(SIGUSR2, NULL, &now);
  SAY("then SIG_DFL: %d\n", now.sa_handler == SIG_DFL);
  raise(SIGUSR2);
  SAY("not here\n");
  return 0;
}

static int t_sigpipe(void) {
  int p[2];
  pipe(p);
  close(p[0]);
  SAY("writing to a pipe without a reader\n");
  write(p[1], "x", 1);
  SAY("not here\n");
  return 0;
}

static int t_term(void) {
  SAY("SIGTERM to itself\n");
  kill(getpid(), SIGTERM);
  SAY("not here\n");
  return 0;
}

static int t_ignored(void) {
  struct sigaction now;
  sigaction(SIGINT, NULL, &now);
  SAY("SIGINT ignored from the parent: %d\n", now.sa_handler == SIG_IGN);
  raise(SIGINT);
  SAY("survived\n");
  return 0;
}


/* step 2: processes. The children are wxprobe's own child-* subcommands (a wasm child on the runner, the same program
 * natively), /bin/sh's for system and popen. */
extern char **environ;
/* (step 3's, for its children) */
static struct sockaddr_in loopback(int port);
static ssize_t send_all(int fd, const char *b, size_t n);

static const char *self;
static int child_main(int argc, char **argv) {
  const char *c = argv[1] + 6;
  if (!strcmp(c, "echo")) {
    for (int i = 2; i < argc; i++) printf("%s%s", argv[i], i + 1 < argc ? " " : "");
    printf("\n");
  } else if (!strcmp(c, "cat")) {
    char b[512];
    ssize_t n;
    while ((n = read(0, b, sizeof b)) > 0) write(1, b, n);
  } else if (!strcmp(c, "stderr")) {
    fprintf(stderr, "%s\n", argc > 2 ? argv[2] : "");
  } else if (!strcmp(c, "exit")) {
    return argc > 2 ? atoi(argv[2]) : 0;
  } else if (!strcmp(c, "pwd")) {
    char b[512];
    printf("%s\n", getcwd(b, sizeof b) ? b : "?");
  } else if (!strcmp(c, "env")) {
    const char *v = argc > 2 ? getenv(argv[2]) : NULL;
    printf("%s\n", v ? v : "<unset>");
  } else if (!strcmp(c, "sleep")) {
    struct timespec t = {atoi(argv[2]) / 1000, (atoi(argv[2]) % 1000) * 1000000};
    nanosleep(&t, NULL);
  } else if (!strcmp(c, "sigint")) {
    raise(SIGINT);
    printf("survived\n");
  } else if (!strcmp(c, "sock-client") || !strcmp(c, "sock-echo")) {
    /* a peer of sock-child (a line each way) and sock-bulk (what it reads, sent back) on 127.0.0.1:argv[2] */
    struct sockaddr_in a = loopback(atoi(argv[2]));
    int s = socket(AF_INET, SOCK_STREAM, 0);
    if (connect(s, (struct sockaddr *)&a, sizeof a)) {
      printf("child: connect %s\n", ename(errno));
      return 1;
    }
    static char b[65536];
    ssize_t n;
    if (!strcmp(c, "sock-client")) {
      send_all(s, "from-child\n", 11);
      n = recv(s, b, sizeof b, 0);
      printf("child got: %.*s", (int)(n < 0 ? 0 : n), b);
    } else {
      while ((n = recv(s, b, sizeof b, 0)) > 0)
        if (send_all(s, b, n) < 0) return 3;
      if (n < 0) return 4;
    }
    close(s);
  } else {
    return 2;
  }
  return 0;
}

/* a child of wxprobe's: child-<what> with its arguments, the file actions fa, the attributes attr */
static pid_t child(const posix_spawn_file_actions_t *fa, const posix_spawnattr_t *attr, char *const *envp, const char *what, ...) {
  char *argv[8] = {(char *)self};
  char name[32];
  snprintf(name, sizeof name, "child-%s", what);
  argv[1] = name;
  va_list ap;
  va_start(ap, what);
  for (int i = 2; i < 7 && (argv[i] = va_arg(ap, char *)); i++);
  va_end(ap);
  pid_t pid = -1;
  int e = strchr(self, '/') ? posix_spawn(&pid, self, fa, attr, argv, envp ? envp : environ)
                            : posix_spawnp(&pid, self, fa, attr, argv, envp ? envp : environ);
  if (e) {
    printf("spawn %s: %s\n", what, ename(e));
    return -1;
  }
  return pid;
}
static void show_status(const char *label, pid_t pid) {
  int st = 0;
  pid_t r = waitpid(pid, &st, 0);
  if (r != pid) SAY("%s: waitpid %ld %s\n", label, (long)r, ename(errno));
  else if (WIFEXITED(st)) SAY("%s: exit %d\n", label, WEXITSTATUS(st));
  else if (WIFSIGNALED(st)) SAY("%s: signal %d\n", label, WTERMSIG(st));
  else SAY("%s: status %#x\n", label, st);
}
static char *drain(int fd) {
  static char b[4096];
  size_t n = 0;
  ssize_t r;
  while (n < sizeof b - 1 && (r = read(fd, b + n, sizeof b - 1 - n)) > 0) n += r;
  b[n] = 0;
  return b;
}
/* a child's output through a pipe on its fd (1 or 2) */
static pid_t piped(int to, int *out, const char *what, const char *arg) {
  int p[2];
  pipe(p);
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_adddup2(&fa, p[1], to);
  posix_spawn_file_actions_addclose(&fa, p[0]);
  posix_spawn_file_actions_addclose(&fa, p[1]);
  pid_t pid = child(&fa, NULL, NULL, what, arg, (char *)0);
  posix_spawn_file_actions_destroy(&fa);
  close(p[1]);
  *out = p[0];
  return pid;
}

static int t_spawn(void) {
  fflush(stdout);
  pid_t pid = child(NULL, NULL, NULL, "echo", "a", "b", (char *)0);
  SAY("a pid: %d\n", pid > 0);
  show_status("echo", pid);
  return 0;
}

static int t_spawn_pipe(void) {
  int r;
  pid_t pid = piped(1, &r, "echo", "piped");
  SAY("got: %s", drain(r));
  close(r);
  show_status("echo", pid);
  return 0;
}

static int t_spawn_stderr(void) {
  int r;
  pid_t pid = piped(2, &r, "stderr", "oops");
  SAY("got: %s", drain(r));
  close(r);
  show_status("stderr", pid);
  return 0;
}

static int t_spawn_stdin(void) {
  int in[2], out[2];
  pipe(in);
  pipe(out);
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_adddup2(&fa, in[0], 0);
  posix_spawn_file_actions_adddup2(&fa, out[1], 1);
  posix_spawn_file_actions_addclose(&fa, in[0]);
  posix_spawn_file_actions_addclose(&fa, in[1]);
  posix_spawn_file_actions_addclose(&fa, out[0]);
  posix_spawn_file_actions_addclose(&fa, out[1]);
  pid_t pid = child(&fa, NULL, NULL, "cat", (char *)0);
  posix_spawn_file_actions_destroy(&fa);
  close(in[0]);
  close(out[1]);
  write(in[1], "line1\nline2\n", 12);
  close(in[1]);
  SAY("cat gave back: %s", drain(out[0]));
  close(out[0]);
  show_status("cat", pid);
  return 0;
}

static int t_spawn_open(void) {
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_addopen(&fa, 1, "wx-spawn-out", O_WRONLY | O_CREAT | O_TRUNC, 0644);
  pid_t pid = child(&fa, NULL, NULL, "echo", "to", "the", "file", (char *)0);
  posix_spawn_file_actions_destroy(&fa);
  show_status("echo", pid);
  SAY("file: %s", slurp("wx-spawn-out"));
  return 0;
}

static int t_spawn_cwd(void) {
  char start[512], want[512];
  getcwd(start, sizeof start);
  mkdir("wx-sub", 0755);
  chdir("wx-sub");
  getcwd(want, sizeof want);
  int r;
  pid_t pid = piped(1, &r, "pwd", NULL);
  char *got = drain(r);
  close(r);
  got[strcspn(got, "\n")] = 0;
  SAY("the child starts in getcwd(): %d\n", !strcmp(got, want));
  show_status("pwd", pid);
  posix_spawn_file_actions_t fa;
  int p[2];
  pipe(p);
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_addchdir_np(&fa, "..");
  posix_spawn_file_actions_adddup2(&fa, p[1], 1);
  posix_spawn_file_actions_addclose(&fa, p[0]);
  posix_spawn_file_actions_addclose(&fa, p[1]);
  pid = child(&fa, NULL, NULL, "pwd", (char *)0);
  posix_spawn_file_actions_destroy(&fa);
  close(p[1]);
  got = drain(p[0]);
  close(p[0]);
  got[strcspn(got, "\n")] = 0;
  SAY("addchdir_np(\"..\"): %d\n", !strcmp(got, start));
  show_status("pwd", pid);
  return 0;
}

static int t_spawn_env(void) {
  int r;
  char *only[] = {"WX=1", NULL};
  int p[2];
  pipe(p);
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_adddup2(&fa, p[1], 1);
  posix_spawn_file_actions_addclose(&fa, p[0]);
  posix_spawn_file_actions_addclose(&fa, p[1]);
  pid_t pid = child(&fa, NULL, only, "env", "WX", (char *)0);
  posix_spawn_file_actions_destroy(&fa);
  close(p[1]);
  SAY("its own environment: %s", drain(p[0]));
  close(p[0]);
  show_status("env", pid);
  setenv("WX2", "two", 1);
  pid = piped(1, &r, "env", "WX2");
  SAY("the process's: %s", drain(r));
  close(r);
  show_status("env", pid);
  return 0;
}

static int t_spawn_exit(void) {
  show_status("exit 7", child(NULL, NULL, NULL, "exit", "7", (char *)0));
  show_status("exit 0", child(NULL, NULL, NULL, "exit", "0", (char *)0));
  return 0;
}

static int t_spawn_notfound(void) {
  pid_t pid;
  char *argv[] = {"wx-no-such-command", NULL};
  SAY("posix_spawnp of nothing on PATH: %s\n", ename(posix_spawnp(&pid, "wx-no-such-command", NULL, NULL, argv, environ)));
  SAY("posix_spawn of no file: %s\n", ename(posix_spawn(&pid, "/wx-no-such-dir/x", NULL, NULL, argv, environ)));
  return 0;
}

static int t_wait_any(void) {
  child(NULL, NULL, NULL, "exit", "4", (char *)0);
  child(NULL, NULL, NULL, "exit", "5", (char *)0);
  int a = 0, b = 0;
  wait(&a);
  wait(&b);
  int x = WEXITSTATUS(a), y = WEXITSTATUS(b);
  SAY("both: %d %d\n", x < y ? x : y, x < y ? y : x);
  SHOW("then none", wait(&a));
  SHOW("waitpid of no child", waitpid(12345, &a, 0));
  return 0;
}

static int t_wait_nohang(void) {
  pid_t pid = child(NULL, NULL, NULL, "sleep", "300", (char *)0);
  int st;
  SHOW("WNOHANG while it runs", waitpid(pid, &st, WNOHANG));
  SAY("then: %d\n", waitpid(pid, &st, 0) == pid);
  SAY("exit %d\n", WIFEXITED(st) ? WEXITSTATUS(st) : -1);
  return 0;
}

static int t_kill_child(void) {
  pid_t pid = child(NULL, NULL, NULL, "sleep", "5000", (char *)0);
  struct timespec t = {0, 100 * 1000000};
  nanosleep(&t, NULL);
  SHOW("kill SIGTERM", kill(pid, SIGTERM));
  show_status("sleep", pid);
  return 0;
}

static int t_spawn_sigdisp(void) {
  signal(SIGINT, SIG_IGN);
  int r;
  pid_t pid = piped(1, &r, "sigint", NULL);
  SAY("SIGINT ignored, the child: %s", drain(r));
  close(r);
  show_status("sigint", pid);
  posix_spawnattr_t attr;
  posix_spawnattr_init(&attr);
  sigset_t def;
  sigemptyset(&def);
  sigaddset(&def, SIGINT);
  posix_spawnattr_setsigdefault(&attr, &def);
  posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGDEF);
  pid = child(NULL, &attr, NULL, "sigint", (char *)0);
  posix_spawnattr_destroy(&attr);
  show_status("POSIX_SPAWN_SETSIGDEF SIGINT", pid);
  return 0;
}

static int t_system(void) {
  fflush(stdout);
  int st = system("exit 7");
  SAY("system exit 7: %d\n", WIFEXITED(st) ? WEXITSTATUS(st) : -1);
  st = system("echo from-sh");
  SAY("system echo: exit %d\n", WIFEXITED(st) ? WEXITSTATUS(st) : -1);
  SAY("system(NULL): %d\n", system(NULL) != 0);
  return 0;
}

static int t_popen(void) {
  FILE *f = popen("echo from-popen", "r");
  char line[128] = {0};
  if (f && fgets(line, sizeof line, f)) SAY("read: %s", line);
  SAY("pclose: %d\n", f ? pclose(f) : -1);
  f = popen("cat > wx-popen-w", "w");
  if (f) fputs("written\n", f);
  SAY("pclose: %d\n", f ? pclose(f) : -1);
  SAY("file: %s", slurp("wx-popen-w"));
  f = popen("exit 3", "r");
  int st = f ? pclose(f) : -1;
  SAY("pclose of exit 3: %d\n", WIFEXITED(st) ? WEXITSTATUS(st) : -1);
  errno = 0;
  int refused = popen("true", "x") == NULL;
  SAY("popen mode x: %d %s\n", refused, ename(errno));
  return 0;
}

/* ---- step 3: sockets (TCP over the loopback, UDP, AF_UNIX, the resolver; children of wxprobe's as peers) ---- */

static const char *fam(int f) { return f == AF_INET ? "AF_INET" : f == AF_INET6 ? "AF_INET6" : f == AF_UNIX ? "AF_UNIX" : f == AF_UNSPEC ? "AF_UNSPEC" : "AF_?"; }
static const char *revents(short r) {
  static char b[64];
  snprintf(b, sizeof b, "%s%s%s%s%s", r & POLLIN ? " POLLIN" : "", r & POLLOUT ? " POLLOUT" : "", r & POLLERR ? " POLLERR" : "",
           r & POLLHUP ? " POLLHUP" : "", r & POLLNVAL ? " POLLNVAL" : "");
  return r ? b + 1 : "0";
}
static short poll1(int fd, short events, int ms) {
  struct pollfd p = {fd, events, 0};
  int n = poll(&p, 1, ms);
  return n < 0 ? -1 : p.revents;
}
static struct sockaddr_in loopback(int port) {
  struct sockaddr_in a;
  memset(&a, 0, sizeof a);
  a.sin_family = AF_INET;
  a.sin_port = htons(port);
  a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  return a;
}
/* a socket of type type bound to 127.0.0.1 and a port of the system's (*a: its address), listening if a stream */
static int bound(int type, struct sockaddr_in *a) {
  int fd = socket(AF_INET, type, 0);
  if (fd < 0) return -1;
  *a = loopback(0);
  socklen_t n = sizeof *a;
  if (bind(fd, (struct sockaddr *)a, sizeof *a) || getsockname(fd, (struct sockaddr *)a, &n) ||
      ((type & ~(SOCK_NONBLOCK | SOCK_CLOEXEC)) == SOCK_STREAM && listen(fd, 8))) {
    SAY("bound: %s\n", ename(errno));
    close(fd);
    return -1;
  }
  return fd;
}
static int sock_error(int fd) {
  int e = -1;
  socklen_t n = sizeof e;
  return getsockopt(fd, SOL_SOCKET, SO_ERROR, &e, &n) ? -errno : e;
}
static char port_arg[16];
static const char *port_of(const struct sockaddr_in *a) {
  snprintf(port_arg, sizeof port_arg, "%d", ntohs(a->sin_port));
  return port_arg;
}
static ssize_t send_all(int fd, const char *b, size_t n) {
  size_t d = 0;
  while (d < n) {
    ssize_t r = send(fd, b + d, n - d, MSG_NOSIGNAL);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0) return -1;
    d += r;
  }
  return d;
}

static int t_sock_tcp(void) {
  struct sockaddr_in a, peer, local, remote;
  int l = bound(SOCK_STREAM, &a);
  SAY("listening: %s %s, a port: %d\n", fam(a.sin_family), inet_ntoa(a.sin_addr), ntohs(a.sin_port) != 0);
  int c = socket(AF_INET, SOCK_STREAM, 0);
  SHOW("connect", connect(c, (struct sockaddr *)&a, sizeof a));
  socklen_t pn = sizeof peer, ln = sizeof local, rn = sizeof remote;
  int s = accept(l, (struct sockaddr *)&peer, &pn);
  SAY("accepted: %d, the peer %s %s, length %d\n", s >= 0, fam(peer.sin_family), inet_ntoa(peer.sin_addr), (int)pn);
  getsockname(c, (struct sockaddr *)&local, &ln);
  getpeername(c, (struct sockaddr *)&remote, &rn);
  SAY("the peer's port is the client's: %d; the client's peer is the listener: %d\n", local.sin_port == peer.sin_port,
      remote.sin_port == a.sin_port && remote.sin_addr.s_addr == a.sin_addr.s_addr);
  char b[64];
  SHOW("send", send(c, "hello", 5, 0));
  ssize_t n = recv(s, b, sizeof b, 0);
  SAY("recv: %.*s\n", (int)(n < 0 ? 0 : n), b);
  SHOW("write", write(s, "world!", 6));
  n = read(c, b, sizeof b);
  SAY("read: %.*s\n", (int)(n < 0 ? 0 : n), b);
  SHOW("shutdown SHUT_WR", shutdown(c, SHUT_WR));
  SHOW("recv at the peer's EOF", recv(s, b, sizeof b, 0));
  SHOW("send after it", send(s, "x", 1, 0));
  n = recv(c, b, sizeof b, 0);
  SAY("and its recv: %.*s\n", (int)(n < 0 ? 0 : n), b);
  close(s);
  SHOW("recv after the peer's close", recv(c, b, sizeof b, 0));
  close(c);
  close(l);
  return 0;
}

static int t_sock_nonblock(void) {
  struct sockaddr_in a;
  int l = bound(SOCK_STREAM | SOCK_NONBLOCK, &a);
  SAY("listener O_NONBLOCK: %d\n", (fcntl(l, F_GETFL) & O_NONBLOCK) != 0);
  SHOW("accept with none pending", accept(l, NULL, NULL));
  SAY("poll of the listener, none pending: %s\n", revents(poll1(l, POLLIN, 0)));
  int c = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
  errno = 0;
  int r = connect(c, (struct sockaddr *)&a, sizeof a);
  SAY("connect: %s\n", r == 0 || errno == EINPROGRESS ? "started" : ename(errno));
  SAY("poll POLLOUT: %s\n", revents(poll1(c, POLLOUT, 5000)));
  SAY("SO_ERROR: %s\n", ename(sock_error(c)));
  SAY("poll of the listener: %s\n", revents(poll1(l, POLLIN, 5000)));
  int s = accept4(l, NULL, NULL, SOCK_NONBLOCK | SOCK_CLOEXEC);
  SAY("accept4: %d, FD_CLOEXEC %d, O_NONBLOCK %d\n", s >= 0, fcntl(s, F_GETFD) == FD_CLOEXEC, (fcntl(s, F_GETFL) & O_NONBLOCK) != 0);
  char b[64];
  SHOW("recv with nothing there", recv(s, b, sizeof b, 0));
  SAY("poll POLLIN with nothing there: %s\n", revents(poll1(s, POLLIN, 0)));
  SHOW("send", send(c, "ping", 4, 0));
  SAY("poll POLLIN: %s\n", revents(poll1(s, POLLIN, 5000)));
  fd_set rd;
  FD_ZERO(&rd);
  FD_SET(s, &rd);
  struct timeval tv = {5, 0};
  SAY("select: %d, readable %d\n", select(s + 1, &rd, NULL, NULL, &tv), FD_ISSET(s, &rd) != 0);
  ssize_t n = recv(s, b, sizeof b, 0);
  SAY("recv: %.*s\n", (int)(n < 0 ? 0 : n), b);
  int bl = socket(AF_INET, SOCK_STREAM, 0);
  SHOW("connect (blocking)", connect(bl, (struct sockaddr *)&a, sizeof a));
  SAY("poll of the listener: %s\n", revents(poll1(l, POLLIN, 5000)));
  int s2 = accept(l, NULL, NULL);
  SAY("accept: %d, O_NONBLOCK %d (not the listener's)\n", s2 >= 0, (fcntl(s2, F_GETFL) & O_NONBLOCK) != 0);
  SHOW("recv MSG_DONTWAIT", recv(bl, b, sizeof b, MSG_DONTWAIT));
  close(c);
  SAY("poll POLLIN after the peer's close: %s\n", revents(poll1(s, POLLIN, 5000)));
  SHOW("recv", recv(s, b, sizeof b, 0));
  close(s);
  close(s2);
  close(bl);
  close(l);
  return 0;
}

static int t_sock_refused(void) {
  struct sockaddr_in a;
  int l = bound(SOCK_STREAM, &a);
  close(l); /* the port is free again: nothing listens there */
  int c = socket(AF_INET, SOCK_STREAM, 0);
  SHOW("connect", connect(c, (struct sockaddr *)&a, sizeof a));
  close(c);
  c = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
  errno = 0;
  int r = connect(c, (struct sockaddr *)&a, sizeof a);
  if (r < 0 && errno == ECONNREFUSED) {
    SAY("connect (non-blocking): refused at once\n");
  } else {
    SAY("connect (non-blocking): %s\n", r == 0 || errno == EINPROGRESS ? "started" : ename(errno));
    SAY("poll POLLOUT: %s\n", revents(poll1(c, POLLOUT, 5000)));
    SAY("SO_ERROR: %s", ename(sock_error(c)));
    SAY(", then %s\n", ename(sock_error(c)));
  }
  close(c);
  return 0;
}

static int t_sock_udp(void) {
  struct sockaddr_in a, b, from;
  int x = bound(SOCK_DGRAM, &a), y = bound(SOCK_DGRAM, &b);
  char buf[64];
  SHOW("sendto", sendto(x, "one", 3, 0, (struct sockaddr *)&b, sizeof b));
  socklen_t fl = sizeof from;
  ssize_t n = recvfrom(y, buf, sizeof buf, 0, (struct sockaddr *)&from, &fl);
  SAY("recvfrom: %.*s, from the sender: %d, length %d\n", (int)(n < 0 ? 0 : n), buf,
      from.sin_port == a.sin_port && from.sin_addr.s_addr == a.sin_addr.s_addr, (int)fl);
  SHOW("getpeername, not connected", getpeername(x, (struct sockaddr *)&from, &fl));
  SHOW("connect", connect(x, (struct sockaddr *)&b, sizeof b));
  fl = sizeof from;
  getpeername(x, (struct sockaddr *)&from, &fl);
  SAY("getpeername: the receiver %d\n", from.sin_port == b.sin_port);
  SHOW("send", send(x, "two", 3, 0));
  n = recv(y, buf, sizeof buf, 0);
  SAY("recv: %.*s\n", (int)(n < 0 ? 0 : n), buf);
  SHOW("send 10 bytes", send(x, "0123456789", 10, 0));
  SHOW("send", send(x, "next", 4, 0));
  n = recv(y, buf, 4, 0);
  SAY("recv into 4 bytes: %zd %.*s\n", n, (int)(n < 0 ? 0 : n), buf);
  n = recv(y, buf, sizeof buf, 0);
  SAY("then: %.*s (the rest of the first is gone)\n", (int)(n < 0 ? 0 : n), buf);
  SHOW("recv MSG_DONTWAIT with nothing there", recv(y, buf, sizeof buf, MSG_DONTWAIT));
  SAY("poll with nothing there: %s\n", revents(poll1(y, POLLIN, 0)));
  SAY("poll POLLOUT: %s\n", revents(poll1(x, POLLOUT, 0)));
  sendto(x, "three", 5, 0, (struct sockaddr *)&b, sizeof b);
  SAY("poll after a datagram: %s\n", revents(poll1(y, POLLIN, 5000)));
  fl = sizeof from;
  n = recvfrom(y, buf, sizeof buf, 0, (struct sockaddr *)&from, &fl);
  SAY("recvfrom: %.*s\n", (int)(n < 0 ? 0 : n), buf);
  close(x);
  close(y);
  return 0;
}

static void show_ai(const char *label, const char *host, const char *serv, int family, int socktype, int flags) {
  struct addrinfo hints, *res = NULL;
  memset(&hints, 0, sizeof hints);
  hints.ai_family = family;
  hints.ai_socktype = socktype;
  hints.ai_flags = flags;
  int e = getaddrinfo(host, serv, &hints, &res);
  if (e) {
    SAY("%s: %s\n", label, e == EAI_NONAME ? "EAI_NONAME" : e == EAI_SERVICE ? "EAI_SERVICE" : e == EAI_FAMILY ? "EAI_FAMILY"
                         : e == EAI_BADFLAGS ? "EAI_BADFLAGS" : e == EAI_SOCKTYPE ? "EAI_SOCKTYPE" : e == EAI_AGAIN ? "EAI_AGAIN" : "EAI_?");
    return;
  }
  SAY("%s:", label);
  for (struct addrinfo *p = res; p; p = p->ai_next) {
    char h[64] = "?";
    int port = 0;
    if (p->ai_family == AF_INET) {
      inet_ntop(AF_INET, &((struct sockaddr_in *)p->ai_addr)->sin_addr, h, sizeof h);
      port = ntohs(((struct sockaddr_in *)p->ai_addr)->sin_port);
    } else if (p->ai_family == AF_INET6) {
      inet_ntop(AF_INET6, &((struct sockaddr_in6 *)p->ai_addr)->sin6_addr, h, sizeof h);
      port = ntohs(((struct sockaddr_in6 *)p->ai_addr)->sin6_port);
    }
    SAY(" %s %s %s %s %d%s%s", fam(p->ai_family), p->ai_socktype == SOCK_STREAM ? "STREAM" : p->ai_socktype == SOCK_DGRAM ? "DGRAM" : "?",
        p->ai_protocol == IPPROTO_TCP ? "TCP" : p->ai_protocol == IPPROTO_UDP ? "UDP" : "?", h, port,
        p->ai_canonname ? " canon " : "", p->ai_canonname ? p->ai_canonname : "");
  }
  SAY("\n");
  freeaddrinfo(res);
}

static void show_ni(const char *label, const struct sockaddr *sa, socklen_t len, socklen_t hostlen, int flags) {
  char h[256] = "", s[32] = "";
  int e = getnameinfo(sa, len, h, hostlen, s, sizeof s, flags);
  if (e) SAY("%s: %s\n", label, e == EAI_FAMILY ? "EAI_FAMILY" : e == EAI_OVERFLOW ? "EAI_OVERFLOW" : e == EAI_NONAME ? "EAI_NONAME" : "EAI_?");
  else SAY("%s: %s %s\n", label, h, s);
}

static int t_sock_resolve(void) {
  show_ai("127.0.0.1 80", "127.0.0.1", "80", AF_INET, SOCK_STREAM, 0);
  show_ai("127.0.0.1 53 dgram", "127.0.0.1", "53", AF_UNSPEC, SOCK_DGRAM, 0);
  show_ai("passive 8080", NULL, "8080", AF_INET, SOCK_STREAM, AI_PASSIVE);
  show_ai("passive 8080 v6", NULL, "8080", AF_INET6, SOCK_STREAM, AI_PASSIVE);
  show_ai("null host v6", NULL, "8080", AF_INET6, SOCK_STREAM, 0);
  show_ai("::1 443", "::1", "443", AF_UNSPEC, SOCK_STREAM, 0);
  show_ai("localhost 22", "localhost", "22", AF_INET, SOCK_STREAM, 0);
  show_ai("v4-mapped", "127.0.0.1", "1", AF_INET6, SOCK_STREAM, AI_V4MAPPED);
  show_ai("canonname", "127.0.0.1", NULL, AF_INET, SOCK_STREAM, AI_CANONNAME);
  show_ai("numerichost of a name", "not-a-number", "80", AF_UNSPEC, SOCK_STREAM, AI_NUMERICHOST);
  show_ai("numericserv of a name", "127.0.0.1", "http", AF_INET, SOCK_STREAM, AI_NUMERICSERV);
  show_ai("neither", NULL, NULL, AF_UNSPEC, SOCK_STREAM, 0);
  show_ai("a bad family", "127.0.0.1", "80", 12345, SOCK_STREAM, 0);
  show_ai("bad flags", "127.0.0.1", "80", AF_INET, SOCK_STREAM, 0x10000);
  struct sockaddr_in a = loopback(8080);
  show_ni("getnameinfo numeric", (struct sockaddr *)&a, sizeof a, 256, NI_NUMERICHOST | NI_NUMERICSERV);
  show_ni("getnameinfo", (struct sockaddr *)&a, sizeof a, 256, NI_NUMERICSERV);
  show_ni("getnameinfo, a short buffer", (struct sockaddr *)&a, sizeof a, 4, NI_NUMERICHOST | NI_NUMERICSERV);
  show_ni("getnameinfo, a short length", (struct sockaddr *)&a, 4, 256, NI_NUMERICHOST);
  struct sockaddr_in6 a6;
  memset(&a6, 0, sizeof a6);
  a6.sin6_family = AF_INET6;
  a6.sin6_port = htons(443);
  inet_pton(AF_INET6, "2001:db8::1", &a6.sin6_addr);
  show_ni("getnameinfo v6", (struct sockaddr *)&a6, sizeof a6, 256, NI_NUMERICHOST | NI_NUMERICSERV);
  a6.sin6_scope_id = 3;
  show_ni("getnameinfo v6 scope", (struct sockaddr *)&a6, sizeof a6, 256, NI_NUMERICHOST | NI_NUMERICSERV);
  struct in_addr i4;
  int ok = inet_pton(AF_INET, "10.1.2.3", &i4);
  SAY("inet_pton 10.1.2.3: %d %s\n", ok, inet_ntoa(i4));
  SAY("inet_pton 1.2.3: %d\n", inet_pton(AF_INET, "1.2.3", &i4));
  return 0;
}

static int t_sock_opts(void) {
  int t = socket(AF_INET, SOCK_STREAM, 0), u = socket(AF_INET, SOCK_DGRAM, 0);
  int x = 0;
  socklen_t n = sizeof x;
  getsockopt(t, SOL_SOCKET, SO_TYPE, &x, &n);
  SAY("SO_TYPE: %s", x == SOCK_STREAM ? "SOCK_STREAM" : "?");
  n = sizeof x;
  getsockopt(u, SOL_SOCKET, SO_TYPE, &x, &n);
  SAY(" %s, length %d\n", x == SOCK_DGRAM ? "SOCK_DGRAM" : "?", (int)n);
  n = sizeof x;
  getsockopt(t, SOL_SOCKET, SO_DOMAIN, &x, &n);
  SAY("SO_DOMAIN: %s\n", fam(x));
  static const struct { const char *name; int level, opt; } flags[] = {
    {"SO_REUSEADDR", SOL_SOCKET, SO_REUSEADDR}, {"SO_KEEPALIVE", SOL_SOCKET, SO_KEEPALIVE}, {"TCP_NODELAY", IPPROTO_TCP, TCP_NODELAY},
  };
  for (size_t i = 0; i < sizeof flags / sizeof *flags; i++) {
    int one = 1, zero = 0, a = -1, b = -1;
    socklen_t al = sizeof a, bl = sizeof b;
    int r1 = setsockopt(t, flags[i].level, flags[i].opt, &one, sizeof one);
    getsockopt(t, flags[i].level, flags[i].opt, &a, &al);
    int r2 = setsockopt(t, flags[i].level, flags[i].opt, &zero, sizeof zero);
    getsockopt(t, flags[i].level, flags[i].opt, &b, &bl);
    SAY("%s: set %d %d, on %d, off %d\n", flags[i].name, r1, r2, a != 0, b != 0);
  }
  int one = 1;
  SAY("SO_ERROR: %s\n", ename(sock_error(t)));
  struct sockaddr_in a;
  int l = bound(SOCK_STREAM, &a), acc = -1;
  n = sizeof acc;
  getsockopt(l, SOL_SOCKET, SO_ACCEPTCONN, &acc, &n);
  SAY("SO_ACCEPTCONN of a listener: %d", acc != 0);
  n = sizeof acc;
  getsockopt(t, SOL_SOCKET, SO_ACCEPTCONN, &acc, &n);
  SAY(", of another: %d\n", acc != 0);
  int sz = 65536;
  SHOW("SO_RCVBUF", setsockopt(t, SOL_SOCKET, SO_RCVBUF, &sz, sizeof sz));
  SHOW("SO_SNDBUF", setsockopt(t, SOL_SOCKET, SO_SNDBUF, &sz, sizeof sz));
  struct linger lg = {1, 2};
  SHOW("SO_LINGER", setsockopt(t, SOL_SOCKET, SO_LINGER, &lg, sizeof lg));
  memset(&lg, 0, sizeof lg);
  n = sizeof lg;
  getsockopt(t, SOL_SOCKET, SO_LINGER, &lg, &n);
  SAY("SO_LINGER: %d %d\n", lg.l_onoff, lg.l_linger);
  int c = socket(AF_INET, SOCK_STREAM, 0);
  connect(c, (struct sockaddr *)&a, sizeof a);
  int s = accept(l, NULL, NULL);
  struct timeval tv = {0, 200000};
  SHOW("SO_RCVTIMEO", setsockopt(c, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv));
  memset(&tv, 0, sizeof tv);
  n = sizeof tv;
  getsockopt(c, SOL_SOCKET, SO_RCVTIMEO, &tv, &n);
  SAY("SO_RCVTIMEO: %ld.%06ld\n", (long)tv.tv_sec, (long)tv.tv_usec);
  struct timespec t0, t1;
  clock_gettime(CLOCK_MONOTONIC, &t0);
  char b[8];
  SHOW("recv with a timeout", recv(c, b, sizeof b, 0));
  clock_gettime(CLOCK_MONOTONIC, &t1);
  long ms = (t1.tv_sec - t0.tv_sec) * 1000 + (t1.tv_nsec - t0.tv_nsec) / 1000000;
  SAY("after it: %d\n", ms >= 150 && ms < 2000);
  SHOW("an unknown option", setsockopt(t, SOL_SOCKET, 9999, &one, sizeof one));
  n = sizeof x;
  SHOW("get an unknown option", getsockopt(t, SOL_SOCKET, 9999, &x, &n));
  SHOW("an unknown TCP option", setsockopt(t, IPPROTO_TCP, 9999, &one, sizeof one));
  SHOW("a short value", setsockopt(t, SOL_SOCKET, SO_REUSEADDR, &one, 1));
  int f = open("wx-sockopt", O_CREAT | O_WRONLY | O_TRUNC, 0644), p[2];
  n = sizeof x;
  SHOW("getsockopt of a file", getsockopt(f, SOL_SOCKET, SO_TYPE, &x, &n));
  pipe(p);
  n = sizeof x;
  SHOW("getsockopt of a pipe", getsockopt(p[0], SOL_SOCKET, SO_TYPE, &x, &n));
  close(f), close(p[0]), close(p[1]), close(s), close(c), close(l), close(t), close(u);
  return 0;
}

static int t_sock_errors(void) {
  SHOW("socket of an unknown family", socket(12345, SOCK_STREAM, 0));
  SHOW("socket of an unknown type", socket(AF_INET, 999, 0));
  int t = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in a = loopback(0), got;
  socklen_t n = sizeof got;
  char b[8];
  SHOW("getpeername, not connected", getpeername(t, (struct sockaddr *)&got, &n));
  SHOW("recv, not connected", recv(t, b, sizeof b, 0));
  SHOW("shutdown, not connected", shutdown(t, SHUT_RDWR));
  SHOW("shutdown 99", shutdown(t, 99));
  SHOW("bind", bind(t, (struct sockaddr *)&a, sizeof a));
  SHOW("bind again", bind(t, (struct sockaddr *)&a, sizeof a));
  SHOW("accept, not listening", accept(t, NULL, NULL));
  n = sizeof got;
  getsockname(t, (struct sockaddr *)&got, &n);
  SHOW("listen", listen(t, 4));
  int t2 = socket(AF_INET, SOCK_STREAM, 0);
  SHOW("bind to a port in use", bind(t2, (struct sockaddr *)&got, sizeof got));
  SHOW("connect, a short length", connect(t2, (struct sockaddr *)&got, 4));
  int u = socket(AF_INET, SOCK_DGRAM, 0);
  SHOW("listen of UDP", listen(u, 4));
  int f = open("wx-sockerr", O_CREAT | O_WRONLY | O_TRUNC, 0644);
  n = sizeof got;
  SHOW("getsockname of a file", getsockname(f, (struct sockaddr *)&got, &n));
  SHOW("connect of a file", connect(f, (struct sockaddr *)&a, sizeof a));
  close(f);
  SHOW("send of a closed fd", send(f, "x", 1, 0));
  close(t), close(t2), close(u);
  return 0;
}

static int t_sock_child(void) {
  struct sockaddr_in a;
  int l = bound(SOCK_STREAM, &a);
  pid_t pid = child(NULL, NULL, NULL, "sock-client", port_of(&a), (char *)0);
  int s = accept(l, NULL, NULL);
  SAY("parent: accepted %d\n", s >= 0);
  char b[64];
  size_t got = 0;
  while (got < sizeof b - 1) {
    ssize_t n = recv(s, b + got, sizeof b - 1 - got, 0);
    if (n <= 0) break;
    got += n;
    if (memchr(b, '\n', got)) break;
  }
  SAY("parent got: %.*s", (int)got, b);
  send_all(s, "from-parent\n", 12);
  show_status("child", pid);
  close(s);
  close(l);
  return 0;
}

/* 4 MiB to a child that sends it back as it reads it: both ways with backpressure, non-blocking with poll here */
static int t_sock_bulk(void) {
  enum { TOTAL = 4 << 20 };
  struct sockaddr_in a;
  int l = bound(SOCK_STREAM, &a);
  pid_t pid = child(NULL, NULL, NULL, "sock-echo", port_of(&a), (char *)0);
  int s = accept(l, NULL, NULL);
  fcntl(s, F_SETFL, O_NONBLOCK);
  static char out[65536], in[65536];
  size_t sent = 0, recvd = 0, bad = 0;
  int shut = 0;
  while (recvd < TOTAL) {
    struct pollfd p = {s, POLLIN | (sent < TOTAL ? POLLOUT : 0), 0};
    if (poll(&p, 1, 10000) <= 0) break;
    if ((p.revents & POLLOUT) && sent < TOTAL) {
      size_t k = TOTAL - sent < sizeof out ? TOTAL - sent : sizeof out;
      for (size_t i = 0; i < k; i++) out[i] = (char)((sent + i) * 7 + ((sent + i) >> 16));
      ssize_t n = send(s, out, k, MSG_NOSIGNAL);
      if (n > 0) sent += n;
      else if (n < 0 && errno != EAGAIN) break;
    }
    if (sent == TOTAL && !shut) shut = !shutdown(s, SHUT_WR);
    if (p.revents & (POLLIN | POLLHUP | POLLERR)) {
      ssize_t n = recv(s, in, sizeof in, 0);
      if (n == 0) break;
      if (n < 0 && errno != EAGAIN) break;
      for (ssize_t i = 0; i < n; i++)
        if (in[i] != (char)((recvd + i) * 7 + ((recvd + i) >> 16))) bad++;
      if (n > 0) recvd += n;
    }
  }
  SAY("sent %zu, got back %zu, wrong %zu, shut %d\n", sent, recvd, bad, shut);
  close(s);
  show_status("echo", pid);
  close(l);
  return 0;
}

static int t_sock_unix(void) {
  unlink("wx-sock");
  struct sockaddr_un u = {.sun_family = AF_UNIX}, got;
  strcpy(u.sun_path, "wx-sock");
  socklen_t ul = offsetof(struct sockaddr_un, sun_path) + strlen(u.sun_path) + 1, n;
  int l = socket(AF_UNIX, SOCK_STREAM, 0);
  SHOW("bind", bind(l, (struct sockaddr *)&u, ul));
  SHOW("listen", listen(l, 4));
  struct stat st;
  SAY("a socket file: %d\n", stat("wx-sock", &st) == 0 && S_ISSOCK(st.st_mode));
  n = sizeof got;
  memset(&got, 0, sizeof got);
  getsockname(l, (struct sockaddr *)&got, &n);
  SAY("getsockname: %s %s, length %d\n", fam(got.sun_family), got.sun_path, (int)n);
  int c = socket(AF_UNIX, SOCK_STREAM, 0);
  SHOW("connect", connect(c, (struct sockaddr *)&u, ul));
  n = sizeof got;
  memset(&got, 0, sizeof got);
  int s = accept(l, (struct sockaddr *)&got, &n);
  SAY("accepted: %d, the peer %s, length %d\n", s >= 0, fam(got.sun_family), (int)n);
  n = sizeof got;
  memset(&got, 0, sizeof got);
  getpeername(c, (struct sockaddr *)&got, &n);
  SAY("getpeername: %s\n", got.sun_path);
  char b[32];
  SHOW("send", send(c, "over-unix", 9, 0));
  ssize_t r = recv(s, b, sizeof b, 0);
  SAY("recv: %.*s\n", (int)(r < 0 ? 0 : r), b);
  int c2 = socket(AF_UNIX, SOCK_STREAM, 0);
  struct sockaddr_un none = {.sun_family = AF_UNIX};
  strcpy(none.sun_path, "wx-no-sock");
  SHOW("connect to no socket", connect(c2, (struct sockaddr *)&none, sizeof none));
  close(c), close(c2), close(s), close(l);
  SHOW("unlink", unlink("wx-sock"));
  return 0;
}

/* a send to a peer that is gone: EPIPE with MSG_NOSIGNAL; then without it, death by SIGPIPE */
static int t_sock_sigpipe(void) {
  struct sockaddr_in a;
  int l = bound(SOCK_STREAM, &a), c = socket(AF_INET, SOCK_STREAM, 0);
  connect(c, (struct sockaddr *)&a, sizeof a);
  int s = accept(l, NULL, NULL);
  close(s);
  close(l);
  int e = 0;
  for (int i = 0; i < 200 && e != EPIPE; i++) {
    if (send(c, "x", 1, MSG_NOSIGNAL) < 0) e = errno;
    struct timespec t = {0, 5 * 1000000};
    nanosleep(&t, NULL);
  }
  SAY("MSG_NOSIGNAL: %s\n", ename(e));
  send(c, "x", 1, 0);
  SAY("survived\n");
  return 0;
}

/* ---- mode bits (the runner's, in filestat's padding: webpod-wasix-stat.c) of files its caller made: wx-mode-x (0755),
 * wx-mode-n (0644), the directory wx-mode-d (0750), the link wx-mode-l (to wx-mode-x); wx-mode-none is not there ---- */
static int t_mode(void) {
  struct stat st;
  if (stat("wx-mode-x", &st)) {
    SAY("wx-mode-x: not there (make wx-mode-x 0755, wx-mode-n 0644, wx-mode-d/ 0750, wx-mode-l -> wx-mode-x first)\n");
    return 2;
  }
  static const char *names[] = {"wx-mode-x", "wx-mode-n", "wx-mode-d", "wx-mode-l", "wx-mode-none"};
  for (size_t i = 0; i < sizeof names / sizeof *names; i++) {
    const char *n = names[i];
    errno = 0;
    int r = stat(n, &st);
    SAY("%s: stat %s %o", n, r ? ename(errno) : "0", r ? 0 : (unsigned)st.st_mode);
    r = lstat(n, &st);
    SAY(", lstat %o", r ? 0 : (unsigned)st.st_mode);
    errno = 0;
    r = access(n, X_OK);
    SAY(", X_OK %s", r ? ename(errno) : "0");
    errno = 0;
    r = access(n, R_OK | W_OK);
    SAY(", R_OK|W_OK %s", r ? ename(errno) : "0");
    int fd = open(n, O_RDONLY);
    if (fd >= 0 && !fstat(fd, &st)) SAY(", fstat %o", (unsigned)st.st_mode);
    if (fd >= 0) close(fd);
    SAY("\n");
  }
  return 0;
}

/* ---- mmap (webpod-wasix-mman.c: a copy in the heap; a shared writable mapping's writes its file's by msync and munmap)
 * of wx-mman, 70000 bytes; offsets of 64 KiB, a page of wasm's (16 of Linux's), and lengths that stay in the last page
 * of the file's (Linux's: past it is SIGBUS) ---- */
static char mman_buf[70000];
static const char *mapped(void *p) { return p == MAP_FAILED ? ename(errno) : "mapped"; }
static int t_mman(void) {
  enum { SIZE = sizeof mman_buf, OFF = 65536 };
  int fd = fresh("wx-mman");
  for (int i = 0; i < SIZE; i++) mman_buf[i] = 'a' + i % 26;
  write(fd, mman_buf, SIZE);

  char *a = mmap(NULL, 100000, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  int zero = a != MAP_FAILED;
  for (int i = 0; zero && i < 100000; i++) zero = !a[i];
  a[99999] = 7;
  int kept = a[99999] == 7;
  SAY("anonymous: zeroed %d, written %d, munmap %d\n", zero, kept, munmap(a, 100000));

  char *p = mmap(NULL, SIZE, PROT_READ | PROT_WRITE, MAP_PRIVATE, fd, 0);
  SAY("private: the file's bytes %d\n", p != MAP_FAILED && !memcmp(p, mman_buf, SIZE));
  p[0] = 'X';
  char mine = p[0];
  int un = munmap(p, SIZE);
  SAY("its write its own: %c, munmap %d, the file's first byte %c\n", mine, un, slurp("wx-mman")[0]);

  char *s = mmap(NULL, 5000, PROT_READ | PROT_WRITE, MAP_SHARED, fd, OFF);
  int same = s != MAP_FAILED && !memcmp(s, mman_buf + OFF, SIZE - OFF), past = 1;
  for (int i = SIZE - OFF; s != MAP_FAILED && i < 5000; i++) past &= !s[i];
  SAY("shared at %d: the file's bytes %d, zero past its end %d\n", OFF, same, past);
  memcpy(s, "SHARED", 6);
  s[4800] = 'Z';
  SAY("msync MS_SYNC: %d\n", msync(s, 5000, MS_SYNC));
  char got[9] = {0};
  pread(fd, got, 6, OFF);
  SAY("then the file at %d: %s\n", OFF, got);
  memcpy(s + 100, "AT-UNMAP", 8);
  SAY("munmap: %d\n", munmap(s, 5000));
  memset(got, 0, sizeof got);
  pread(fd, got, 8, OFF + 100);
  struct stat st;
  fstat(fd, &st);
  SAY("then the file at %d: %s, its size %ld (a write past its end not in it)\n", OFF + 100, got, (long)st.st_size);

  int ro = open("wx-mman", O_RDONLY);
  char *r = mmap(NULL, SIZE, PROT_READ, MAP_SHARED, ro, 0);
  close(ro);
  memcpy(got, r + OFF, 6);
  got[6] = 0;
  SAY("read-only shared, its fd closed: %s at %d, munmap %d\n", got, OFF, munmap(r, SIZE));
  int rw = open("wx-mman", O_RDWR);
  char *w = mmap(NULL, 10, PROT_READ | PROT_WRITE, MAP_SHARED, rw, 0);
  close(rw);
  memcpy(w, "0123456789", 10);
  un = munmap(w, 10);
  SAY("shared writable, its fd closed: munmap %d, the file %.12s\n", un, slurp("wx-mman"));

  int rdonly = open("wx-mman", O_RDONLY), wronly = open("wx-mman", O_WRONLY);
  errno = 0;
  SAY("length 0: %s\n", mapped(mmap(NULL, 0, PROT_READ, MAP_PRIVATE, fd, 0)));
  SAY("neither private nor shared: %s\n", mapped(mmap(NULL, 10, PROT_READ, 0, fd, 0)));
  SAY("shared writable of an O_RDONLY fd: %s\n", mapped(mmap(NULL, 10, PROT_READ | PROT_WRITE, MAP_SHARED, rdonly, 0)));
  SAY("private of an O_WRONLY fd: %s\n", mapped(mmap(NULL, 10, PROT_READ, MAP_PRIVATE, wronly, 0)));
  SAY("a closed fd: %s\n", mapped(mmap(NULL, 10, PROT_READ, MAP_PRIVATE, 99, 0)));
  char *x = mmap(NULL, 10, PROT_READ, MAP_PRIVATE, rdonly, 0);
  SHOW("msync of it", msync(x, 10, MS_SYNC));
  SHOW("msync MS_SYNC | MS_ASYNC", msync(x, 10, MS_SYNC | MS_ASYNC));
  munmap(x, 10);
  SHOW("msync of what munmap unmapped", msync(x, 10, MS_SYNC));
  close(rdonly);
  close(wronly);
  close(fd);
  return 0;
}

int main(int argc, char **argv) {
  static const struct { const char *name; int (*run)(void); } tests[] = {
    {"dup", t_dup}, {"dup2", t_dup2}, {"dup3", t_dup3}, {"fcntl", t_fcntl}, {"pipe", t_pipe}, {"pipe2", t_pipe2},
    {"pipe-full", t_pipe_full}, {"poll", t_poll}, {"cwd", t_cwd}, {"ids", t_ids}, {"signal", t_signal},
    {"sigaction", t_sigaction}, {"sigmask", t_sigmask}, {"alarm", t_alarm}, {"itimer", t_itimer},
    {"resethand", t_resethand}, {"sigpipe", t_sigpipe}, {"term", t_term}, {"ignored", t_ignored},
    {"spawn", t_spawn}, {"spawn-pipe", t_spawn_pipe}, {"spawn-stdin", t_spawn_stdin}, {"spawn-stderr", t_spawn_stderr},
    {"spawn-open", t_spawn_open}, {"spawn-cwd", t_spawn_cwd}, {"spawn-env", t_spawn_env}, {"spawn-exit", t_spawn_exit},
    {"spawn-notfound", t_spawn_notfound}, {"wait-any", t_wait_any}, {"wait-nohang", t_wait_nohang},
    {"kill-child", t_kill_child}, {"spawn-sigdisp", t_spawn_sigdisp}, {"system", t_system}, {"popen", t_popen},
    {"sock-tcp", t_sock_tcp}, {"sock-nonblock", t_sock_nonblock}, {"sock-refused", t_sock_refused}, {"sock-udp", t_sock_udp},
    {"sock-resolve", t_sock_resolve}, {"sock-opts", t_sock_opts}, {"sock-errors", t_sock_errors}, {"sock-child", t_sock_child},
    {"sock-bulk", t_sock_bulk}, {"sock-unix", t_sock_unix}, {"sock-sigpipe", t_sock_sigpipe}, {"mode", t_mode},
    {"mman", t_mman},
  };
  setvbuf(stdout, NULL, _IOLBF, 0);
  self = getenv("WXPROBE_SELF") ? getenv("WXPROBE_SELF") : argv[0];
  if (argc > 1 && !strncmp(argv[1], "child-", 6)) return child_main(argc, argv);
  for (size_t i = 0; argc > 1 && i < sizeof tests / sizeof *tests; i++)
    if (!strcmp(argv[1], tests[i].name)) return tests[i].run();
  fprintf(stderr, "wxprobe: unknown subcommand %s\n", argc > 1 ? argv[1] : "(none)");
  return 2;
}
