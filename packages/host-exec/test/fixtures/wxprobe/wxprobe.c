/* wxprobe: a C test program of wasix-lite's first step (docs/design/wasix-lite.md §7: file descriptors, pipes,
 * poll, the working directory, the process's ids, signals), built from this one source for wasm32-wasip1 with wasi-sdk
 * 34 and libwebpod-wasix (webpod-tools' scripts/tools/common: build.sh here) and for this machine (cc): each subcommand prints the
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
 *   step 4 (threads):      the threads build alone (-pthread: wasm32-wasip1-threads, build.sh's wxprobe-threads.js;
 *                          natively with -pthread). On wasi-threads and preview 1 alone: thread-create, thread-mutex,
 *                          thread-cond, thread-tls, thread-sleep, thread-file, thread-raise: print, exit 0;
 *                          thread-exit (exit 5 from a thread), thread-return (main returns 3, a thread running),
 *                          thread-term (dies of SIGTERM raised in a thread: the runner's proc_raise). With wasix-lite's
 *                          pipes, processes and signals: thread-pipe, thread-spawn, thread-signal, thread-kill (a child
 *                          of wxprobe's, child-kill, signals it), thread-wait-signal (one while the main thread waits in
 *                          sem_wait, in pthread_join), thread-wait-timed (sem_timedwait and pthread_cond_timedwait over
 *                          several of libwebpod-wasix's slices): print, exit 0; thread-wait-term, thread-wait-kill (die of
 *                          SIGTERM, SIGKILL from a child while the main thread waits in pthread_join).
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
#include <sys/epoll.h>
#include <sys/eventfd.h>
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
#ifdef _REENTRANT
    case EBUSY: return "EBUSY";
    case EDEADLK: return "EDEADLK";
    case EPERM: return "EPERM";
#endif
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
static void sleep_until(volatile int *flag, int want, int max_ms) {
  for (int i = 0; i < max_ms / 20 && *flag < want; i++) {
    struct timespec t = {0, 20 * 1000000};
    nanosleep(&t, NULL);
  }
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
  /* one long sleep for the alarm to land in (between two short ones, its handler runs and no sleep is interrupted) */
  struct timespec t = {3, 0};
  int interrupted = nanosleep(&t, NULL) < 0 && errno == EINTR;
  SAY("fired: %d, it interrupted a sleep (EINTR): %d\n", alarms, interrupted);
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
#ifdef _REENTRANT
  } else if (!strcmp(c, "kill")) {
    /* thread-kill's: a signal to its parent from another process, once the parent says (a byte on stdin) */
    char b;
    if (read(0, &b, 1) != 1 || kill(getppid(), atoi(argv[2]))) return 1;
#endif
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

/* A child whose stdin and stdout are a connected socket (inetd's way): child-cat sends back what came in. */
static int t_sock_stdio(void) {
  struct sockaddr_in a;
  int l = bound(SOCK_STREAM, &a);
  int c = socket(AF_INET, SOCK_STREAM, 0);
  int k = connect(c, (struct sockaddr *)&a, sizeof a);
  int s = accept(l, NULL, NULL);
  SAY("connected %d accepted %d\n", k, s >= 0);
  send_all(c, "through a socket\n", 17);
  shutdown(c, SHUT_WR);
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_adddup2(&fa, s, 0);
  posix_spawn_file_actions_adddup2(&fa, s, 1);
  pid_t pid = child(&fa, NULL, NULL, "cat", (char *)0);
  show_status("child", pid);
  close(s);
  char b[64];
  size_t got = 0;
  ssize_t n;
  while (got < sizeof b - 1 && (n = recv(c, b + got, sizeof b - 1 - got, 0)) > 0) got += n;
  SAY("back: %.*s", (int)got, b);
  close(c);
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

#ifdef _REENTRANT
/* ---- step 4 (threads; the threads build alone: -pthread, for wasm32-wasip1-threads build.sh's wxprobe-threads.js):
 * pthread's threads, mutexes and conditions, thread-local storage and errno; a thread's fds (the process's), pipes,
 * children and sleeps; signals with threads (a thread's mask and raise; the process's on the main thread:
 * docs/design/wasix-lite.md §2.4). What a thread does is printed by the main thread after it, so the lines are the same
 * each run. ---- */
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>

static void msleep(int n) {
  struct timespec t = {n / 1000, (n % 1000) * 1000000L};
  nanosleep(&t, NULL);
}
static long long now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1000LL + t.tv_nsec / 1000000;
}
static int wait_flag(atomic_int *f, int max_ms) {
  for (int i = 0; i < max_ms / 10 && !atomic_load(f); i++) msleep(10);
  return atomic_load(f);
}
/* fn(arg) in a thread of its own, joined: its value */
static intptr_t in_thread(void *(*fn)(void *), void *arg) {
  pthread_t t;
  void *r = NULL;
  if (pthread_create(&t, NULL, fn, arg)) return -1;
  pthread_join(t, &r);
  return (intptr_t)r;
}

static void *t_plus1(void *a) { return (void *)((intptr_t)a + 1); }
static void *t_self(void *a) {
  *(pthread_t *)a = pthread_self();
  return NULL;
}
static atomic_int detached_ran;
static void *t_detached(void *a) {
  (void)a;
  msleep(20);
  atomic_store(&detached_ran, 1);
  return NULL;
}
static void *t_stack(void *a) {
  (void)a;
  volatile char b[200000];
  for (size_t i = 0; i < sizeof b; i++) b[i] = (char)(i & 1);
  return (void *)(intptr_t)(b[1] + b[sizeof b - 1]);
}

static int t_thread_create(void) {
  pthread_t t[8];
  int created = 0, each = 1;
  long sum = 0;
  for (int i = 0; i < 8; i++) created += !pthread_create(&t[i], NULL, t_plus1, (void *)(intptr_t)(10 * i));
  for (int i = 0; i < 8; i++) {
    void *r = NULL;
    each &= !pthread_join(t[i], &r) && (intptr_t)r == 10 * i + 1;
    sum += (long)(intptr_t)r;
  }
  SAY("8 at once: created %d, joined with each its value %d, their sum %ld\n", created, each, sum);
  pthread_t e, its;
  pthread_create(&e, NULL, t_self, &its);
  pthread_join(e, NULL);
  SAY("pthread_self in it: the one created %d, not the main thread %d\n", !!pthread_equal(its, e), !pthread_equal(its, pthread_self()));
  pthread_attr_t attr;
  pthread_attr_init(&attr);
  pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
  int r = pthread_create(&e, &attr, t_detached, NULL);
  pthread_attr_destroy(&attr);
  SAY("create detached: %s, it ran %d\n", ename(r), wait_flag(&detached_ran, 5000));
  atomic_store(&detached_ran, 0);
  pthread_create(&e, NULL, t_detached, NULL);
  r = pthread_detach(e);
  SAY("pthread_detach: %s, it ran %d\n", ename(r), wait_flag(&detached_ran, 5000));
  size_t size = 0;
  pthread_attr_init(&attr);
  pthread_attr_setstacksize(&attr, 512 * 1024);
  pthread_attr_getstacksize(&attr, &size);
  void *v = NULL;
  if (!pthread_create(&e, &attr, t_stack, NULL)) pthread_join(e, &v);
  pthread_attr_destroy(&attr);
  SAY("a stack of %zu KiB, 200000 bytes of it used: %ld\n", size / 1024, (long)(intptr_t)v);
  return 0;
}

static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
static long under_mutex;
static atomic_long atomically;
static void *t_count(void *a) {
  for (int i = 0; i < (int)(intptr_t)a; i++) {
    pthread_mutex_lock(&mu);
    under_mutex++;
    pthread_mutex_unlock(&mu);
    atomic_fetch_add(&atomically, 1);
  }
  return NULL;
}
static void *t_trylock(void *a) {
  int e = pthread_mutex_trylock(a);
  if (!e) pthread_mutex_unlock(a);
  return (void *)(intptr_t)e;
}
static void *t_unlock(void *a) { return (void *)(intptr_t)pthread_mutex_unlock(a); }
static void *t_tryrd(void *a) {
  int e = pthread_rwlock_tryrdlock(a);
  if (!e) pthread_rwlock_unlock(a);
  return (void *)(intptr_t)e;
}
static void *t_trywr(void *a) {
  int e = pthread_rwlock_trywrlock(a);
  if (!e) pthread_rwlock_unlock(a);
  return (void *)(intptr_t)e;
}
static pthread_once_t once = PTHREAD_ONCE_INIT;
static atomic_int onces;
static void once_init(void) { atomic_fetch_add(&onces, 1); }
static void *t_once(void *a) {
  (void)a;
  pthread_once(&once, once_init);
  return NULL;
}

static int t_thread_mutex(void) {
  pthread_t t[4];
  for (int i = 0; i < 4; i++) pthread_create(&t[i], NULL, t_count, (void *)(intptr_t)20000);
  for (int i = 0; i < 4; i++) pthread_join(t[i], NULL);
  SAY("4 threads, 20000 each: under the mutex %ld, atomic %ld\n", under_mutex, (long)atomic_load(&atomically));
  pthread_mutex_lock(&mu);
  int held = (int)in_thread(t_trylock, &mu);
  pthread_mutex_unlock(&mu);
  SAY("trylock in another thread: held %s, released %s\n", ename(held), ename((int)in_thread(t_trylock, &mu)));
  pthread_mutexattr_t ma;
  pthread_mutex_t rec, chk;
  pthread_mutexattr_init(&ma);
  pthread_mutexattr_settype(&ma, PTHREAD_MUTEX_RECURSIVE);
  pthread_mutex_init(&rec, &ma);
  int a1 = pthread_mutex_lock(&rec), a2 = pthread_mutex_lock(&rec);
  pthread_mutex_unlock(&rec);
  int still = (int)in_thread(t_trylock, &rec);
  pthread_mutex_unlock(&rec);
  SAY("recursive: locked twice %s %s, unlocked once still held %s, twice free %s\n", ename(a1), ename(a2), ename(still), ename((int)in_thread(t_trylock, &rec)));
  pthread_mutexattr_settype(&ma, PTHREAD_MUTEX_ERRORCHECK);
  pthread_mutex_init(&chk, &ma);
  pthread_mutex_lock(&chk);
  int again = pthread_mutex_lock(&chk), other = (int)in_thread(t_unlock, &chk);
  pthread_mutex_unlock(&chk);
  SAY("errorcheck: locked again %s, unlocked by another thread %s\n", ename(again), ename(other));
  pthread_mutexattr_destroy(&ma);
  for (int i = 0; i < 4; i++) pthread_create(&t[i], NULL, t_once, NULL);
  for (int i = 0; i < 4; i++) pthread_join(t[i], NULL);
  SAY("pthread_once in 4 threads: ran %d\n", atomic_load(&onces));
  pthread_rwlock_t rw = PTHREAD_RWLOCK_INITIALIZER;
  pthread_rwlock_rdlock(&rw);
  int rd = (int)in_thread(t_tryrd, &rw), wr = (int)in_thread(t_trywr, &rw);
  pthread_rwlock_unlock(&rw);
  SAY("rwlock read-held: another reader %s, a writer %s; released, a writer %s\n", ename(rd), ename(wr), ename((int)in_thread(t_trywr, &rw)));
  return 0;
}

#define SLOTS 4
static struct {
  pthread_mutex_t mu;
  pthread_cond_t filled, emptied;
  int buf[SLOTS], head, n, done;
} queue = {PTHREAD_MUTEX_INITIALIZER, PTHREAD_COND_INITIALIZER, PTHREAD_COND_INITIALIZER, {0}, 0, 0, 0};
struct took {
  long sum;
  int count;
};
static void *t_produce(void *a) {
  for (int i = 1; i <= (int)(intptr_t)a; i++) {
    pthread_mutex_lock(&queue.mu);
    while (queue.n == SLOTS) pthread_cond_wait(&queue.emptied, &queue.mu);
    queue.buf[(queue.head + queue.n++) % SLOTS] = i;
    pthread_cond_signal(&queue.filled);
    pthread_mutex_unlock(&queue.mu);
  }
  pthread_mutex_lock(&queue.mu);
  queue.done = 1;
  pthread_cond_broadcast(&queue.filled);
  pthread_mutex_unlock(&queue.mu);
  return NULL;
}
static void *t_consume(void *a) {
  struct took *t = a;
  for (;;) {
    pthread_mutex_lock(&queue.mu);
    while (!queue.n && !queue.done) pthread_cond_wait(&queue.filled, &queue.mu);
    if (!queue.n) {
      pthread_mutex_unlock(&queue.mu);
      return NULL;
    }
    int v = queue.buf[queue.head];
    queue.head = (queue.head + 1) % SLOTS;
    queue.n--;
    pthread_cond_signal(&queue.emptied);
    pthread_mutex_unlock(&queue.mu);
    t->sum += v;
    t->count++;
  }
}
static pthread_mutex_t go_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t go_cv = PTHREAD_COND_INITIALIZER;
static int go, waiting, woken;
static void *t_wait_go(void *a) {
  (void)a;
  pthread_mutex_lock(&go_mu);
  waiting++;
  pthread_cond_broadcast(&go_cv);
  while (!go) pthread_cond_wait(&go_cv, &go_mu);
  woken++;
  pthread_mutex_unlock(&go_mu);
  return NULL;
}

static int t_thread_cond(void) {
  pthread_t p, c[2];
  struct took took[2] = {{0, 0}, {0, 0}};
  pthread_create(&p, NULL, t_produce, (void *)(intptr_t)2000);
  for (int i = 0; i < 2; i++) pthread_create(&c[i], NULL, t_consume, &took[i]);
  pthread_join(p, NULL);
  for (int i = 0; i < 2; i++) pthread_join(c[i], NULL);
  SAY("2000 through 4 slots to 2 consumers: %d taken, their sum %ld\n", took[0].count + took[1].count, took[0].sum + took[1].sum);
  pthread_t w[3];
  for (int i = 0; i < 3; i++) pthread_create(&w[i], NULL, t_wait_go, NULL);
  pthread_mutex_lock(&go_mu);
  while (waiting < 3) pthread_cond_wait(&go_cv, &go_mu);
  go = 1;
  pthread_cond_broadcast(&go_cv);
  pthread_mutex_unlock(&go_mu);
  for (int i = 0; i < 3; i++) pthread_join(w[i], NULL);
  SAY("broadcast to 3 waiting: woken %d\n", woken);
  struct timespec dl;
  clock_gettime(CLOCK_REALTIME, &dl);
  dl.tv_nsec += 100 * 1000000L;
  if (dl.tv_nsec >= 1000000000L) dl.tv_sec++, dl.tv_nsec -= 1000000000L;
  pthread_mutex_lock(&go_mu);
  long long t0 = now_ms();
  int e = pthread_cond_timedwait(&go_cv, &go_mu, &dl);
  long long took_ms = now_ms() - t0;
  pthread_mutex_unlock(&go_mu);
  SAY("timedwait of 100 ms, no signal: %s, after 90 ms or more %d\n", ename(e), took_ms >= 90);
  return 0;
}

static _Thread_local int tls_n = 100;
static pthread_barrier_t bar;
struct tls {
  int add, start, end, err, err_after;
  int *errno_at;
};
static void *t_tls(void *a) {
  struct tls *o = a;
  o->start = tls_n;
  tls_n += o->add;
  errno = 0;
  close(-1);
  o->err = errno;
  o->errno_at = &errno;
  pthread_barrier_wait(&bar);
  pthread_barrier_wait(&bar);
  o->err_after = errno;
  o->end = tls_n;
  return NULL;
}

static int t_thread_tls(void) {
  struct tls o[3] = {{.add = 1}, {.add = 2}, {.add = 3}};
  pthread_t t[3];
  pthread_barrier_init(&bar, NULL, 4);
  tls_n = 7;
  for (int i = 0; i < 3; i++) pthread_create(&t[i], NULL, t_tls, &o[i]);
  pthread_barrier_wait(&bar);
  errno = 0;
  open("wx-no-such-file", O_RDONLY);
  int mine = errno;
  pthread_barrier_wait(&bar);
  for (int i = 0; i < 3; i++) pthread_join(t[i], NULL);
  pthread_barrier_destroy(&bar);
  int starts = 1, ends = 1, errs = 1, own = 1;
  for (int i = 0; i < 3; i++) {
    starts &= o[i].start == 100;
    ends &= o[i].end == 100 + o[i].add;
    errs &= o[i].err == EBADF && o[i].err_after == EBADF;
    own &= o[i].errno_at != &errno && (i == 0 || o[i].errno_at != o[i - 1].errno_at);
  }
  SAY("_Thread_local in 3 threads: each starts at its initializer %d, its own after %d; the main thread's %d\n", starts, ends, tls_n);
  SAY("errno: the main thread's %s while each thread's EBADF %d, at an address of its own %d\n", ename(mine), errs, own);
  return 0;
}

struct sleeper {
  atomic_int woke;
  int r;
  long long slept;
};
static void *t_sleeper(void *a) {
  struct sleeper *s = a;
  long long t0 = now_ms();
  struct timespec t = {0, 300 * 1000000L};
  s->r = nanosleep(&t, NULL);
  s->slept = now_ms() - t0;
  atomic_store(&s->woke, 1);
  return NULL;
}

static int t_thread_sleep(void) {
  struct sleeper s = {0};
  pthread_t t;
  pthread_create(&t, NULL, t_sleeper, &s);
  int fd = fresh("wx-thread-sleep"), steps = 0;
  for (int i = 0; i < 5; i++) {
    char line[16];
    int n = snprintf(line, sizeof line, "step %d\n", i);
    steps += write(fd, line, n) == n;
    msleep(20);
  }
  close(fd);
  int woke = atomic_load(&s.woke);
  pthread_join(t, NULL);
  SAY("while a thread sleeps 300 ms, the main thread: %d steps, the thread still asleep after them %d\n", steps, !woke);
  SAY("the thread: nanosleep %d, slept its 300 ms %d\n", s.r, s.slept >= 295);
  SAY("file: %s", slurp("wx-thread-sleep"));
  return 0;
}

static void *t_read_fd(void *a) {
  static char b[64];
  ssize_t n = read(*(int *)a, b, sizeof b - 1);
  b[n < 0 ? 0 : n] = 0;
  return b;
}
static void *t_seek(void *a) { return (void *)(intptr_t)lseek(*(int *)a, 5, SEEK_SET); }
static void *t_close(void *a) { return (void *)(intptr_t)close(*(int *)a); }
static void *t_open_write(void *a) {
  int fd = open(a, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (fd >= 0) write(fd, "from a thread\n", 14);
  return (void *)(intptr_t)fd;
}
static void *t_slurp(void *a) { return slurp(a); }
static void *t_own_file(void *a) {
  char name[32], line[32];
  snprintf(name, sizeof name, "wx-thread-%d", (int)(intptr_t)a);
  int fd = fresh(name), n = snprintf(line, sizeof line, "thread %d\n", (int)(intptr_t)a);
  int ok = fd >= 0 && write(fd, line, n) == n;
  close(fd);
  return (void *)(intptr_t)ok;
}

static int t_thread_file(void) {
  int fd = fresh("wx-thread-in");
  write(fd, "from the main thread\n", 21);
  close(fd);
  fd = open("wx-thread-in", O_RDONLY);
  SAY("the main thread's fd, read in a thread: %s", (char *)in_thread(t_read_fd, &fd));
  long at = (long)in_thread(t_seek, &fd);
  char b[64];
  ssize_t n = read(fd, b, sizeof b - 1);
  b[n < 0 ? 0 : n] = 0;
  SAY("lseek in a thread: %ld, then the main thread reads: %s", at, b);
  int closed = (int)in_thread(t_close, &fd);
  errno = 0;
  n = read(fd, b, 1);
  SAY("closed in a thread: %d, then the main thread's read %ld %s\n", closed, (long)n, n < 0 ? ename(errno) : "");
  int wfd = (int)in_thread(t_open_write, "wx-thread-out");
  SAY("a thread's open: %d\n", wfd >= 0);
  write(wfd, "and the main thread\n", 20);
  close(wfd);
  SAY("its file, read by path in a thread:\n%s", (char *)in_thread(t_slurp, "wx-thread-out"));
  pthread_t t[4];
  int ok = 0, same = 0;
  for (int i = 0; i < 4; i++) pthread_create(&t[i], NULL, t_own_file, (void *)(intptr_t)i);
  for (int i = 0; i < 4; i++) {
    void *r = NULL;
    pthread_join(t[i], &r);
    ok += (int)(intptr_t)r;
  }
  for (int i = 0; i < 4; i++) {
    char name[32], line[32];
    snprintf(name, sizeof name, "wx-thread-%d", i);
    snprintf(line, sizeof line, "thread %d\n", i);
    same += !strcmp(slurp(name), line);
  }
  SAY("4 threads at once, a file each: written %d, read back %d\n", ok, same);
  return 0;
}

static pthread_t raised_on;
static atomic_int raised;
static void on_raised(int sig) {
  (void)sig;
  raised_on = pthread_self();
  atomic_fetch_add(&raised, 1);
}
struct masked {
  int inherited, before, pending, after, on_it, mine;
};
static void *t_masked(void *a) {
  struct masked *o = a;
  sigset_t cur, s;
  pthread_sigmask(SIG_BLOCK, NULL, &cur);
  o->inherited = sigismember(&cur, SIGUSR2);
  raise(SIGUSR2);
  o->before = atomic_load(&raised);
  sigpending(&cur);
  o->pending = sigismember(&cur, SIGUSR2);
  sigemptyset(&s);
  sigaddset(&s, SIGUSR2);
  pthread_sigmask(SIG_UNBLOCK, &s, NULL);
  o->after = atomic_load(&raised);
  o->on_it = !!pthread_equal(raised_on, pthread_self());
  sigemptyset(&s);
  sigaddset(&s, SIGUSR1);
  pthread_sigmask(SIG_BLOCK, &s, NULL);
  pthread_sigmask(SIG_BLOCK, NULL, &cur);
  o->mine = sigismember(&cur, SIGUSR1);
  return NULL;
}
static void *t_raise1(void *a) {
  (void)a;
  raise(SIGUSR1);
  return (void *)(intptr_t)(atomic_load(&raised) == 2 && pthread_equal(raised_on, pthread_self()));
}

static int t_thread_raise(void) {
  signal(SIGUSR1, on_raised);
  signal(SIGUSR2, on_raised);
  sigset_t s, cur;
  sigemptyset(&s);
  sigaddset(&s, SIGUSR2);
  SAY("pthread_sigmask SIG_BLOCK SIGUSR2: %s\n", ename(pthread_sigmask(SIG_BLOCK, &s, NULL)));
  struct masked o = {0};
  in_thread(t_masked, &o);
  SAY("a thread starts with its creator's mask: SIGUSR2 blocked %d\n", o.inherited);
  SAY("raise in it while blocked: ran %d, pending in the thread %d\n", o.before, o.pending);
  sigpending(&cur);
  SAY("not the main thread's: pending %d\n", sigismember(&cur, SIGUSR2));
  SAY("unblocked in the thread: ran %d, on that thread %d\n", o.after, o.on_it);
  pthread_sigmask(SIG_BLOCK, NULL, &cur);
  SAY("its SIGUSR1 blocked %d, not in the main thread's mask %d\n", o.mine, !sigismember(&cur, SIGUSR1));
  pthread_sigmask(SIG_UNBLOCK, &s, NULL);
  SAY("unblocked in the main thread: ran %d (none held for it)\n", atomic_load(&raised));
  SAY("raise SIGUSR1 in a thread: the handler on it, at once %d\n", (int)in_thread(t_raise1, NULL));
  SAY("pthread_sigmask bad how: %s\n", ename(pthread_sigmask(99, &s, NULL)));
  return 0;
}

static void *t_exit5(void *a) {
  (void)a;
  msleep(50);
  SAY("exit 5 from a thread, the main thread in pthread_join\n");
  exit(5);
}
static int t_thread_exit(void) {
  pthread_t t;
  pthread_create(&t, NULL, t_exit5, NULL);
  pthread_join(t, NULL);
  SAY("not here\n");
  return 0;
}

static void *t_raise_term(void *a) {
  (void)a;
  SAY("SIGTERM raised in a thread\n");
  raise(SIGTERM);
  SAY("not here\n");
  return NULL;
}
static int t_thread_term(void) {
  pthread_t t;
  pthread_create(&t, NULL, t_raise_term, NULL);
  pthread_join(t, NULL);
  SAY("not here\n");
  return 0;
}

static void *t_forever(void *a) {
  (void)a;
  for (;;) msleep(1000);
  return NULL;
}
static int t_thread_return(void) {
  pthread_t t;
  pthread_create(&t, NULL, t_forever, NULL);
  msleep(50);
  SAY("main returns 3, a thread still running\n");
  return 3;
}

struct piper {
  int fd, wrong;
  long n;
  long long blocked;
  short revents;
  char got[16];
};
static char pattern(long i) { return (char)('a' + i % 23); }
static void *t_pipe_writer(void *a) {
  struct piper *p = a;
  char b[4096];
  for (long i = 0; i < 64; i++) {
    for (int j = 0; j < 4096; j++) b[j] = pattern(i * 4096 + j);
    if (write(p->fd, b, sizeof b) == (ssize_t)sizeof b) p->n += sizeof b;
    else p->wrong++;
  }
  close(p->fd);
  return NULL;
}
static void *t_pipe_reader(void *a) {
  struct piper *p = a;
  char b[1000];
  ssize_t r;
  while ((r = read(p->fd, b, sizeof b)) > 0)
    for (ssize_t i = 0; i < r; i++) p->wrong += b[i] != pattern(p->n++);
  return NULL;
}
static void *t_pipe_wait(void *a) {
  struct piper *p = a;
  long long t0 = now_ms();
  ssize_t r = read(p->fd, p->got, sizeof p->got - 1);
  p->blocked = now_ms() - t0;
  p->got[r < 0 ? 0 : r] = 0;
  return NULL;
}
static void *t_pipe_poll(void *a) {
  struct piper *p = a;
  struct pollfd f = {p->fd, POLLIN, 0};
  p->n = poll(&f, 1, 5000);
  p->revents = f.revents;
  return NULL;
}
static void *t_pipe_sigpipe(void *a) {
  struct piper *p = a;
  sigset_t s, pend;
  sigemptyset(&s);
  sigaddset(&s, SIGPIPE);
  pthread_sigmask(SIG_BLOCK, &s, NULL);
  errno = 0;
  p->n = write(p->fd, "x", 1);
  p->wrong = errno;
  sigpending(&pend);
  p->revents = (short)sigismember(&pend, SIGPIPE);
  return NULL;
}

/* An eventfd's blocking read in one thread, woken by another's write (the process side's wait). */
static void *t_event_writer(void *arg) {
  struct timespec ts = {0, 50 * 1000 * 1000};
  nanosleep(&ts, NULL);
  eventfd_write(*(int *)arg, 7);
  return NULL;
}
static int t_thread_eventfd(void) {
  int e = eventfd(0, 0);
  pthread_t t;
  pthread_create(&t, NULL, t_event_writer, &e);
  uint64_t v = 0;
  int r = eventfd_read(e, &v);
  pthread_join(t, NULL);
  int ep = epoll_create1(0);
  struct epoll_event ev = {.events = EPOLLIN, .data.fd = e}, got[1];
  epoll_ctl(ep, EPOLL_CTL_ADD, e, &ev);
  pthread_create(&t, NULL, t_event_writer, &e);
  int n = epoll_wait(ep, got, 1, 5000);
  pthread_join(t, NULL);
  SAY("eventfd from a thread: read %d %llu, epoll_wait woken %d\n", r, (unsigned long long)v, n);
  return 0;
}

/* pthread_exit: from a call 20 deep, its value to the joiner, its cleanup handlers (last pushed first) and its key's
 * destructor; a detached thread's; then 8 threads' values (the stacks of those that ended taken again) */
static pthread_key_t px_key;
static _Atomic int px_dtor, px_order;
static void px_on_dtor(void *v) { (void)v; px_dtor++; }
static void px_cleanup(void *v) { px_order = px_order * 10 + (int)(intptr_t)v; }
static volatile int px_depth;
static void px_deep(void);
static void (*volatile px_next)(void) = px_deep;
static void px_deep(void) {
  if (px_depth-- > 0) {
    px_next();
    SAY("not here\n");
    return;
  }
  pthread_exit((void *)42);
}
static void *px_thread(void *a) {
  (void)a;
  pthread_setspecific(px_key, (void *)1);
  pthread_cleanup_push(px_cleanup, (void *)1);
  pthread_cleanup_push(px_cleanup, (void *)2);
  px_depth = 20;
  px_deep();
  pthread_cleanup_pop(0);
  pthread_cleanup_pop(0);
  return NULL;
}
static _Atomic int px_detached_ran;
static void *px_detached(void *a) {
  (void)a;
  px_detached_ran = 1;
  pthread_exit(NULL);
}
static void *px_square(void *a) { pthread_exit((void *)((intptr_t)a * (intptr_t)a)); }
static int t_thread_pthread_exit(void) {
  pthread_key_create(&px_key, px_on_dtor);
  pthread_t t;
  void *v = NULL;
  pthread_create(&t, NULL, px_thread, NULL);
  int j = pthread_join(t, &v);
  SAY("pthread_exit 20 calls deep: joined %d, its value %d; cleanup handlers %d; key destructor %d\n", j, (int)(intptr_t)v, (int)px_order, (int)px_dtor);
  pthread_attr_t at;
  pthread_attr_init(&at);
  pthread_attr_setdetachstate(&at, PTHREAD_CREATE_DETACHED);
  pthread_create(&t, &at, px_detached, NULL);
  for (int i = 0; i < 200 && !px_detached_ran; i++) msleep(10);
  msleep(100);
  pthread_t ts[8];
  intptr_t sum = 0;
  for (intptr_t i = 0; i < 8; i++) pthread_create(&ts[i], NULL, px_square, (void *)i);
  for (int i = 0; i < 8; i++) { pthread_join(ts[i], &v); sum += (intptr_t)v; }
  SAY("a detached thread's pthread_exit: it ran %d; then 8 threads' values: their sum %d\n", (int)px_detached_ran, (int)sum);
  return 0;
}

/* pthread_exit of the main thread: the process goes on until its last thread ends, then exits 0 */
static void *pm_later(void *a) {
  (void)a;
  msleep(300);
  SAY("the thread, 300 ms on: still running\n");
  return NULL;
}
static int t_thread_main_exit(void) {
  pthread_t t;
  pthread_create(&t, NULL, pm_later, NULL);
  SAY("the main thread's pthread_exit, a thread running\n");
  pthread_exit(NULL);
}

/* pthread_kill: a signal to one thread, its handler there; one it blocks held in it; signal 0; to itself */
static _Atomic int pk_ran, pk_ready, pk_stop, pk_pending;
static pthread_t pk_on;
static void pk_handler(int s) {
  (void)s;
  pk_ran++;
  pk_on = pthread_self();
}
static void *pk_thread(void *a) {
  (void)a;
  sigset_t m;
  sigemptyset(&m);
  sigaddset(&m, SIGUSR2);
  pthread_sigmask(SIG_BLOCK, &m, NULL);
  pk_ready = 1;
  while (!pk_stop) msleep(10);
  sigpending(&m);
  pk_pending = sigismember(&m, SIGUSR2);
  return NULL;
}
static int t_thread_pthread_kill(void) {
  signal(SIGUSR1, pk_handler);
  signal(SIGUSR2, pk_handler);
  pthread_t t;
  pthread_create(&t, NULL, pk_thread, NULL);
  while (!pk_ready) msleep(10);
  int r = pthread_kill(t, SIGUSR1);
  for (int i = 0; i < 200 && !pk_ran; i++) msleep(10);
  SAY("pthread_kill SIGUSR1: %s, the handler ran %d, on that thread %d\n", ename(r), (int)pk_ran, pthread_equal(pk_on, t) != 0);
  r = pthread_kill(t, SIGUSR2);
  msleep(200);
  SAY("SIGUSR2, which it blocks: %s, ran %d\n", ename(r), (int)pk_ran);
  SAY("signal 0: %s; signal 999: %s\n", ename(pthread_kill(t, 0)), ename(pthread_kill(t, 999)));
  pk_stop = 1;
  pthread_join(t, NULL);
  SAY("held in it: pending %d, not in the main thread's\n", (int)pk_pending);
  r = pthread_kill(pthread_self(), SIGUSR1);
  SAY("to itself: %s, ran %d, on the main thread %d\n", ename(r), (int)pk_ran, pthread_equal(pk_on, pthread_self()) != 0);
  return 0;
}

static int t_thread_pipe(void) {
  int p[2];
  pipe(p);
  struct piper w = {.fd = p[1]};
  pthread_t t;
  pthread_create(&t, NULL, t_pipe_writer, &w);
  char b[1000];
  long got = 0;
  int wrong = 0;
  ssize_t r;
  while ((r = read(p[0], b, sizeof b)) > 0)
    for (ssize_t i = 0; i < r; i++) wrong += b[i] != pattern(got++);
  pthread_join(t, NULL);
  close(p[0]);
  SAY("256 KiB from a thread through a pipe: written %ld %d, read %ld, wrong %d, then EOF %ld\n", w.n, w.wrong, got, wrong, (long)r);
  pipe(p);
  struct piper rd = {.fd = p[0]};
  pthread_create(&t, NULL, t_pipe_reader, &rd);
  char out[4096];
  long sent = 0;
  for (int i = 0; i < 25; i++) {
    for (int j = 0; j < 4096; j++) out[j] = pattern(sent + j);
    if (write(p[1], out, sizeof out) == (ssize_t)sizeof out) sent += sizeof out;
  }
  close(p[1]);
  pthread_join(t, NULL);
  close(p[0]);
  SAY("100 KiB to a thread: sent %ld, it read %ld, wrong %d\n", sent, rd.n, rd.wrong);
  pipe(p);
  struct piper wt = {.fd = p[0]};
  pthread_create(&t, NULL, t_pipe_wait, &wt);
  msleep(100);
  write(p[1], "late", 4);
  pthread_join(t, NULL);
  SAY("a thread's read of an empty pipe waits: got %s, after 90 ms or more %d\n", wt.got, wt.blocked >= 90);
  struct piper pl = {.fd = p[0]};
  pthread_create(&t, NULL, t_pipe_poll, &pl);
  msleep(50);
  write(p[1], "x", 1);
  pthread_join(t, NULL);
  SAY("poll in a thread, then a write: %ld %s\n", pl.n, revents(pl.revents));
  close(p[0]);
  struct piper sp = {.fd = p[1]};
  in_thread(t_pipe_sigpipe, &sp);
  sigset_t pend;
  sigpending(&pend);
  SAY("no reader, SIGPIPE blocked in the writing thread: write %ld %s, SIGPIPE pending in it %d, not in the main thread %d\n", sp.n, ename(sp.wrong), sp.revents, !sigismember(&pend, SIGPIPE));
  close(p[1]);
  return 0;
}

/* (a child's output, read into the caller's buffer: drain's is one of the process's) */
static void drain_into(int fd, char *b, size_t size) {
  size_t n = 0;
  ssize_t r;
  while (n < size - 1 && (r = read(fd, b + n, size - 1 - n)) > 0) n += r;
  b[n] = 0;
}
struct spawned {
  const char *arg;
  int status;
  char out[64];
};
static int status_of(pid_t pid) {
  int st = 0;
  pid_t w;
  while ((w = waitpid(pid, &st, 0)) < 0 && errno == EINTR);
  return w == pid && WIFEXITED(st) ? WEXITSTATUS(st) : -1;
}
static void *t_spawn_echo(void *a) {
  struct spawned *s = a;
  int r;
  pid_t pid = piped(1, &r, "echo", s->arg);
  drain_into(r, s->out, sizeof s->out);
  close(r);
  s->status = status_of(pid);
  return NULL;
}
static void *t_child_exit(void *a) {
  struct spawned *s = a;
  s->status = status_of(child(NULL, NULL, NULL, "exit", s->arg, (char *)0));
  return NULL;
}
static void *t_wait_child(void *a) {
  (void)a;
  int st = 0;
  pid_t w = wait(&st);
  return (void *)(intptr_t)(w > 0 && WIFEXITED(st) ? WEXITSTATUS(st) : -1);
}
static void *t_popen_line(void *a) {
  struct spawned *s = a;
  char cmd[64];
  snprintf(cmd, sizeof cmd, "echo %s", s->arg);
  FILE *f = popen(cmd, "r");
  if (!f) return NULL;
  if (!fgets(s->out, sizeof s->out, f)) s->out[0] = 0;
  int st = pclose(f);
  s->status = WIFEXITED(st) ? WEXITSTATUS(st) : -1;
  return NULL;
}

static int t_thread_spawn(void) {
  struct spawned e = {.arg = "from-a-thread"};
  pthread_t t;
  fflush(stdout);
  pthread_create(&t, NULL, t_spawn_echo, &e);
  int mine = status_of(child(NULL, NULL, NULL, "exit", "3", (char *)0));
  pthread_join(t, NULL);
  SAY("a thread's child, through a pipe: %s", e.out);
  SAY("its exit %d; the main thread's child at the same time: exit %d\n", e.status, mine);
  struct spawned x[3] = {{.arg = "4"}, {.arg = "5"}, {.arg = "6"}};
  pthread_t ts[3];
  for (int i = 0; i < 3; i++) pthread_create(&ts[i], NULL, t_child_exit, &x[i]);
  for (int i = 0; i < 3; i++) pthread_join(ts[i], NULL);
  SAY("3 threads, a child each, waitpid of its own: exit %d %d %d\n", x[0].status, x[1].status, x[2].status);
  child(NULL, NULL, NULL, "exit", "9", (char *)0);
  SAY("wait in a thread for the main thread's child: exit %d\n", (int)in_thread(t_wait_child, NULL));
  struct spawned po[2] = {{.arg = "popen-0"}, {.arg = "popen-1"}};
  for (int i = 0; i < 2; i++) pthread_create(&ts[i], NULL, t_popen_line, &po[i]);
  for (int i = 0; i < 2; i++) pthread_join(ts[i], NULL);
  SAY("popen in 2 threads at once: %s", po[0].out);
  SAY("and %s", po[1].out);
  SAY("pclose: %d %d\n", po[0].status, po[1].status);
  return 0;
}

static pthread_t signalled_on;
static atomic_int signalled;
static void on_signalled(int sig) {
  (void)sig;
  signalled_on = pthread_self();
  atomic_fetch_add(&signalled, 1);
}
struct worker {
  atomic_int stop;
  int eintr;
  long rounds;
};
static void *t_work(void *a) {
  struct worker *w = a;
  while (!atomic_load(&w->stop)) {
    struct timespec t = {0, 10 * 1000000L};
    if (nanosleep(&t, NULL) < 0 && errno == EINTR) w->eintr++;
    w->rounds++;
  }
  return NULL;
}

static int t_thread_signal(void) {
  pthread_t self_t = pthread_self();
  struct sigaction a;
  memset(&a, 0, sizeof a);
  a.sa_handler = on_signalled;
  sigaction(SIGALRM, &a, NULL);
  struct worker w = {0};
  pthread_t t;
  pthread_create(&t, NULL, t_work, &w);
  struct itimerval v = {{0, 0}, {0, 100000}};
  setitimer(ITIMER_REAL, &v, NULL);
  struct timespec ts = {3, 0}, left = {0, 0};
  errno = 0;
  int r = nanosleep(&ts, &left);
  const char *how = r < 0 ? ename(errno) : "0";
  msleep(50);
  atomic_store(&w.stop, 1);
  pthread_join(t, NULL);
  SAY("SIGALRM with a thread running: the handler ran %d, on the main thread %d; its sleep of 3 s %s, 2 s or more left %d\n", atomic_load(&signalled), !!pthread_equal(signalled_on, self_t), how, left.tv_sec >= 2);
  SAY("the thread went on, not interrupted: %d\n", w.eintr == 0 && w.rounds > 0);
  return 0;
}

static int t_thread_kill(void) {
  pthread_t self_t = pthread_self();
  struct sigaction a;
  memset(&a, 0, sizeof a);
  a.sa_handler = on_signalled;
  sigaction(SIGUSR1, &a, NULL);
  struct worker w = {0};
  pthread_t t;
  pthread_create(&t, NULL, t_work, &w);
  char sig[8];
  snprintf(sig, sizeof sig, "%d", SIGUSR1);
  /* (the child signals once posix_spawn is done here: a native one blocks the thread's signals meanwhile) */
  int p[2];
  pipe(p);
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_adddup2(&fa, p[0], 0);
  posix_spawn_file_actions_addclose(&fa, p[0]);
  posix_spawn_file_actions_addclose(&fa, p[1]);
  fflush(stdout);
  pid_t pid = child(&fa, NULL, NULL, "kill", sig, (char *)0);
  posix_spawn_file_actions_destroy(&fa);
  close(p[0]);
  write(p[1], "k", 1);
  close(p[1]);
  int st = status_of(pid);
  int ran = wait_flag(&signalled, 5000);
  msleep(50);
  atomic_store(&w.stop, 1);
  pthread_join(t, NULL);
  SAY("a child's SIGUSR1 to the process, a thread running: the child exit %d, the handler ran %d, on the main thread %d\n", st, ran, !!pthread_equal(signalled_on, self_t));
  SAY("the thread went on, not interrupted: %d\n", w.eintr == 0 && w.rounds > 0);
  return 0;
}

/* ---- the main thread in a futex wait (wasi-libc's: memory.atomic.wait32, which the runner cannot interrupt; in
 * slices in libwebpod-wasix, webpod-wasix-thread.c) when a signal comes from another process (a child of wxprobe's,
 * child-kill, told to by a thread 200 ms on): sem_wait answers EINTR once its handler ran, pthread_join waits on to
 * its thread's end; SIGTERM's and SIGKILL's default actions end the process in a join (thread-wait-term, -kill) ---- */
#include <semaphore.h>
struct later {
  int fd, ms;
};
static void *t_tell_later(void *a) {
  struct later *l = a;
  msleep(l->ms);
  write(l->fd, "k", 1);
  close(l->fd);
  return NULL;
}
/* a child-kill of sig, told (a byte on its stdin) ms from now by a thread of its own (*t): the child's pid */
static pid_t kill_later(int sig, int ms, pthread_t *t, struct later *l) {
  char s[8];
  snprintf(s, sizeof s, "%d", sig);
  int p[2];
  pipe(p);
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_adddup2(&fa, p[0], 0);
  posix_spawn_file_actions_addclose(&fa, p[0]);
  posix_spawn_file_actions_addclose(&fa, p[1]);
  fflush(stdout);
  pid_t pid = child(&fa, NULL, NULL, "kill", s, (char *)0);
  posix_spawn_file_actions_destroy(&fa);
  close(p[0]);
  *l = (struct later){p[1], ms};
  pthread_create(t, NULL, t_tell_later, l);
  return pid;
}
static void *t_sleep_ms(void *a) {
  msleep((int)(intptr_t)a);
  return NULL;
}

static int t_thread_wait_signal(void) {
  pthread_t self_t = pthread_self(), teller, t;
  struct sigaction a;
  memset(&a, 0, sizeof a);
  a.sa_handler = on_signalled;
  sigaction(SIGUSR1, &a, NULL);
  struct later l;
  sem_t sem;
  sem_init(&sem, 0, 0);
  pid_t pid = kill_later(SIGUSR1, 200, &teller, &l);
  errno = 0;
  int r = sem_wait(&sem);
  const char *how = r ? ename(errno) : "0";
  pthread_join(teller, NULL);
  int st = status_of(pid);
  SAY("sem_wait, a SIGUSR1 from another process: %d %s, the handler ran %d, on the main thread %d; the child exit %d\n", r, how, atomic_load(&signalled), !!pthread_equal(signalled_on, self_t), st);
  atomic_store(&signalled, 0);
  long long t0 = now_ms();
  pthread_create(&t, NULL, t_sleep_ms, (void *)(intptr_t)700);
  pid = kill_later(SIGUSR1, 200, &teller, &l);
  int j = pthread_join(t, NULL);
  long long waited = now_ms() - t0;
  pthread_join(teller, NULL);
  st = status_of(pid);
  SAY("pthread_join of a thread of 700 ms, a SIGUSR1 meanwhile: %d, the handler ran %d, to its end %d; the child exit %d\n", j, atomic_load(&signalled), waited >= 600, st);
  return 0;
}
/* the process ended by sig, its default action, while its main thread waits in a join */
static int wait_end(int sig) {
  pthread_t t, teller;
  struct later l;
  pthread_create(&t, NULL, t_sleep_ms, (void *)(intptr_t)20000);
  kill_later(sig, 200, &teller, &l);
  SAY("joining a thread of 20 s, signal %d on its way\n", sig);
  pthread_join(t, NULL);
  SAY("joined: the signal did not end it\n");
  return 0;
}
static int t_thread_wait_term(void) { return wait_end(SIGTERM); }
static int t_thread_wait_kill(void) { return wait_end(SIGKILL); }
/* timed waits over several slices: their time up (ETIMEDOUT, not before it nor a slice after), or woken by another
 * thread in the middle of a slice (at once) */
static struct timespec in_ms(int ms) {
  struct timespec ts;
  clock_gettime(CLOCK_REALTIME, &ts);
  ts.tv_sec += ms / 1000;
  ts.tv_nsec += (ms % 1000) * 1000000L;
  if (ts.tv_nsec >= 1000000000L) ts.tv_sec++, ts.tv_nsec -= 1000000000L;
  return ts;
}
static pthread_mutex_t timed_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t timed_cv = PTHREAD_COND_INITIALIZER;
static int timed_flag;
static void *t_post_later(void *a) {
  msleep(150);
  sem_post(a);
  return NULL;
}
static void *t_signal_later(void *a) {
  (void)a;
  msleep(150);
  pthread_mutex_lock(&timed_mu);
  timed_flag = 1;
  pthread_cond_signal(&timed_cv);
  pthread_mutex_unlock(&timed_mu);
  return NULL;
}
// One thread waits in a read of stdin (a pipe kept open, nothing written yet) while another writes stdout: each write
// is out as soon as it is made, not once the read returns (CPython's debugpy: its reader thread on stdin, its writer
// on stdout). ticks <n>: written by the thread that does not read.
struct stdin_waiter { ssize_t n; };
static void *t_stdin_read(void *a) {
  struct stdin_waiter *w = a;
  char b[64];
  w->n = read(0, b, sizeof b);
  return NULL;
}
static void ticks(void) {
  for (int i = 0; i < 5; i++) {
    char s[32];
    int l = snprintf(s, sizeof s, "tick %d\n", i);
    write(1, s, l);
    msleep(100);
  }
}
static void *t_ticks(void *a) { (void)a; ticks(); return NULL; }
static int t_thread_stdin_out(void) {
  struct stdin_waiter w = {0};
  pthread_t t;
  pthread_create(&t, NULL, t_stdin_read, &w);
  ticks();
  pthread_join(t, NULL);
  SAY("a thread's read of stdin: %ld\n", (long)w.n);
  return 0;
}
static int t_thread_stdin_main(void) {
  struct stdin_waiter w = {0};
  pthread_t t;
  pthread_create(&t, NULL, t_ticks, NULL);
  t_stdin_read(&w);
  pthread_join(t, NULL);
  SAY("the main thread's read of stdin: %ld\n", (long)w.n);
  return 0;
}
// A thread waits in a recv of a connected socket; another shuts the socket down (SHUT_RDWR): the recv returns 0 at
// once (debugpy's channels: one thread reads, another closes the stream with a shutdown).
struct sock_waiter { int fd; ssize_t n; long long took; };
static void *t_sock_recv(void *a) {
  struct sock_waiter *w = a;
  char b[16];
  long long t0 = now_ms();
  w->n = recv(w->fd, b, sizeof b, 0);
  w->took = now_ms() - t0;
  return NULL;
}
static int t_thread_sock_shutdown(void) {
  struct sockaddr_in a;
  int l = bound(SOCK_STREAM, &a);
  int c = socket(AF_INET, SOCK_STREAM, 0);
  connect(c, (struct sockaddr *)&a, sizeof a);
  int s = accept(l, NULL, NULL);
  struct sock_waiter w = {.fd = c};
  pthread_t t;
  pthread_create(&t, NULL, t_sock_recv, &w);
  msleep(150);
  SHOW("shutdown SHUT_RDWR", shutdown(c, SHUT_RDWR));
  pthread_join(t, NULL);
  SAY("the other thread's recv: %ld, after 100 ms or more %d, before 1 s %d\n", (long)w.n, w.took >= 100, w.took < 1000);
  close(s);
  close(c);
  close(l);
  return 0;
}
static int t_thread_wait_timed(void) {
  sem_t s;
  sem_init(&s, 0, 0);
  struct timespec dl = in_ms(250);
  long long t0 = now_ms();
  errno = 0;
  int r = sem_timedwait(&s, &dl);
  const char *how = r ? ename(errno) : "0";
  long long took = now_ms() - t0;
  SAY("sem_timedwait of 250 ms, no post: %d %s, after 240 ms or more %d, before 400 ms %d\n", r, how, took >= 240, took < 400);
  pthread_t t;
  pthread_create(&t, NULL, t_post_later, &s);
  dl = in_ms(1000);
  t0 = now_ms();
  r = sem_timedwait(&s, &dl);
  took = now_ms() - t0;
  pthread_join(t, NULL);
  SAY("sem_timedwait of 1 s, a post at 150 ms: %d, before 250 ms %d\n", r, took < 250);
  pthread_mutex_lock(&timed_mu);
  dl = in_ms(250);
  t0 = now_ms();
  int e = pthread_cond_timedwait(&timed_cv, &timed_mu, &dl);
  took = now_ms() - t0;
  pthread_mutex_unlock(&timed_mu);
  SAY("pthread_cond_timedwait of 250 ms, no signal: %s, after 240 ms or more %d, before 400 ms %d\n", ename(e), took >= 240, took < 400);
  pthread_create(&t, NULL, t_signal_later, NULL);
  pthread_mutex_lock(&timed_mu);
  dl = in_ms(1000);
  t0 = now_ms();
  e = 0;
  while (!timed_flag && !e) e = pthread_cond_timedwait(&timed_cv, &timed_mu, &dl);
  took = now_ms() - t0;
  pthread_mutex_unlock(&timed_mu);
  pthread_join(t, NULL);
  SAY("pthread_cond_timedwait of 1 s, a signal at 150 ms: %s, woken %d, before 250 ms %d\n", e ? ename(e) : "0", timed_flag, took < 250);
  return 0;
}
#endif

/* epoll and eventfd (libwebpod-wasix's webpod-wasix-epoll.c on wasix-lite's epoll_* and fd_event): the interest list,
 * level-triggered readiness, EPOLLONESHOT, a hang-up, a timeout, a closed fd gone from the list; an eventfd's counter,
 * its semaphore mode, in epoll and poll. */
static int t_epoll(void) {
  int p[2];
  pipe(p);
  int ep = epoll_create1(EPOLL_CLOEXEC);
  SAY("create %d cloexec %d\n", ep >= 0, (fcntl(ep, F_GETFD) & FD_CLOEXEC) != 0);
  struct epoll_event ev = {.events = EPOLLIN, .data.u64 = 0x1122334455667788ULL}, got[4];
  SAY("add %d\n", epoll_ctl(ep, EPOLL_CTL_ADD, p[0], &ev));
  errno = 0;
  int again = epoll_ctl(ep, EPOLL_CTL_ADD, p[0], &ev);
  SAY("add again %d %d\n", again, errno == EEXIST);
  SAY("empty %d\n", epoll_wait(ep, got, 4, 0));
  write(p[1], "x", 1);
  int n = epoll_wait(ep, got, 4, 1000);
  SAY("readable %d in %d data %d\n", n, n == 1 && (got[0].events & EPOLLIN) != 0, n == 1 && got[0].data.u64 == 0x1122334455667788ULL);
  SAY("still %d\n", epoll_wait(ep, got, 4, 0));
  char c;
  read(p[0], &c, 1);
  SAY("drained %d\n", epoll_wait(ep, got, 4, 0));
  struct epoll_event wev = {.events = EPOLLOUT, .data.fd = p[1]};
  epoll_ctl(ep, EPOLL_CTL_ADD, p[1], &wev);
  n = epoll_wait(ep, got, 4, 0);
  SAY("writable %d out %d fd %d\n", n, n == 1 && (got[0].events & EPOLLOUT) != 0, n == 1 && got[0].data.fd == p[1]);
  SAY("del %d\n", epoll_ctl(ep, EPOLL_CTL_DEL, p[1], NULL));
  ev.events = EPOLLIN | EPOLLONESHOT;
  SAY("mod %d\n", epoll_ctl(ep, EPOLL_CTL_MOD, p[0], &ev));
  write(p[1], "y", 1);
  int once = epoll_wait(ep, got, 4, 0), then = epoll_wait(ep, got, 4, 0);
  SAY("oneshot %d then %d\n", once, then);
  ev.events = EPOLLIN;
  epoll_ctl(ep, EPOLL_CTL_MOD, p[0], &ev);
  read(p[0], &c, 1);
  close(p[1]);
  n = epoll_wait(ep, got, 4, 1000);
  SAY("hangup %d hup %d\n", n, n == 1 && (got[0].events & EPOLLHUP) != 0);
  int q[2];
  pipe(q);
  int ep2 = epoll_create(1);
  struct epoll_event e2 = {.events = EPOLLIN};
  epoll_ctl(ep2, EPOLL_CTL_ADD, q[0], &e2);
  struct timeval a, b;
  gettimeofday(&a, NULL);
  n = epoll_wait(ep2, got, 4, 50);
  gettimeofday(&b, NULL);
  long ms = (b.tv_sec - a.tv_sec) * 1000 + (b.tv_usec - a.tv_usec) / 1000;
  SAY("timeout %d waited %d\n", n, ms >= 40);
  close(q[0]);
  SAY("closed %d\n", epoll_wait(ep2, got, 4, 0));
  errno = 0;
  int absent = epoll_ctl(ep2, EPOLL_CTL_DEL, q[1], NULL);
  SAY("del absent %d %d\n", absent, errno == ENOENT);
  errno = 0;
  int bad = epoll_ctl(ep, 99, p[0], &ev);
  SAY("bad op %d %d\n", bad, errno == EINVAL);
  errno = 0;
  int notep = epoll_wait(q[1], got, 4, 0);
  SAY("not an epoll %d %d\n", notep, errno == EINVAL);
  return 0;
}

static int t_eventfd(void) {
  int e = eventfd(3, EFD_NONBLOCK);
  uint64_t v = 0;
  ssize_t r = read(e, &v, 8);
  SAY("read %d %llu\n", (int)r, (unsigned long long)v);
  errno = 0;
  r = read(e, &v, 8);
  SAY("empty %d %d\n", (int)r, errno == EAGAIN);
  eventfd_write(e, 2);
  eventfd_write(e, 5);
  eventfd_read(e, &v);
  SAY("summed %llu\n", (unsigned long long)v);
  int s = eventfd(2, EFD_SEMAPHORE | EFD_NONBLOCK);
  uint64_t s1 = 0, s2 = 0;
  eventfd_read(s, &s1);
  eventfd_read(s, &s2);
  errno = 0;
  int s3 = eventfd_read(s, &v);
  SAY("semaphore %llu %llu then %d %d\n", (unsigned long long)s1, (unsigned long long)s2, s3, errno == EAGAIN);
  int ep = epoll_create1(0);
  struct epoll_event ev = {.events = EPOLLIN, .data.fd = e}, got[2];
  epoll_ctl(ep, EPOLL_CTL_ADD, e, &ev);
  int idle = epoll_wait(ep, got, 2, 0);
  eventfd_write(e, 1);
  int woken = epoll_wait(ep, got, 2, 0);
  SAY("epoll idle %d woken %d fd %d\n", idle, woken, woken == 1 && got[0].data.fd == e);
  struct pollfd pf = {.fd = e, .events = POLLIN | POLLOUT};
  int pr = poll(&pf, 1, 0);
  SAY("poll %d in %d out %d\n", pr, !!(pf.revents & POLLIN), !!(pf.revents & POLLOUT));
  char small[4];
  errno = 0;
  r = read(e, small, sizeof small);
  SAY("short read %d %d\n", (int)r, errno == EINVAL);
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
    {"sock-bulk", t_sock_bulk}, {"sock-unix", t_sock_unix}, {"sock-sigpipe", t_sock_sigpipe}, {"sock-stdio", t_sock_stdio}, {"mode", t_mode},
    {"mman", t_mman}, {"epoll", t_epoll}, {"eventfd", t_eventfd},
#ifdef _REENTRANT
    {"thread-create", t_thread_create}, {"thread-mutex", t_thread_mutex}, {"thread-cond", t_thread_cond},
    {"thread-tls", t_thread_tls}, {"thread-sleep", t_thread_sleep}, {"thread-file", t_thread_file},
    {"thread-raise", t_thread_raise}, {"thread-exit", t_thread_exit}, {"thread-term", t_thread_term},
    {"thread-return", t_thread_return}, {"thread-pipe", t_thread_pipe}, {"thread-spawn", t_thread_spawn},
    {"thread-signal", t_thread_signal}, {"thread-kill", t_thread_kill}, {"thread-wait-signal", t_thread_wait_signal},
    {"thread-wait-term", t_thread_wait_term}, {"thread-wait-kill", t_thread_wait_kill}, {"thread-wait-timed", t_thread_wait_timed},
    {"thread-stdin-out", t_thread_stdin_out}, {"thread-stdin-main", t_thread_stdin_main},
    {"thread-sock-shutdown", t_thread_sock_shutdown}, {"thread-eventfd", t_thread_eventfd},
    {"thread-pthread-exit", t_thread_pthread_exit}, {"thread-main-exit", t_thread_main_exit}, {"thread-pthread-kill", t_thread_pthread_kill},
#endif
  };
  setvbuf(stdout, NULL, _IOLBF, 0);
  self = getenv("WXPROBE_SELF") ? getenv("WXPROBE_SELF") : argv[0];
  if (argc > 1 && !strncmp(argv[1], "child-", 6)) return child_main(argc, argv);
  for (size_t i = 0; argc > 1 && i < sizeof tests / sizeof *tests; i++)
    if (!strcmp(argv[1], tests[i].name)) return tests[i].run();
  fprintf(stderr, "wxprobe: unknown subcommand %s\n", argc > 1 ? argv[1] : "(none)");
  return 2;
}
