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
 * Errors are printed by name (WASI's errno numbers are not Linux's). It runs in a directory of its own (it writes
 * files there: wx-*). */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/time.h>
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
  };
  setvbuf(stdout, NULL, _IOLBF, 0);
  self = getenv("WXPROBE_SELF") ? getenv("WXPROBE_SELF") : argv[0];
  if (argc > 1 && !strncmp(argv[1], "child-", 6)) return child_main(argc, argv);
  for (size_t i = 0; argc > 1 && i < sizeof tests / sizeof *tests; i++)
    if (!strcmp(argv[1], tests[i].name)) return tests[i].run();
  fprintf(stderr, "wxprobe: unknown subcommand %s\n", argc > 1 ? argv[1] : "(none)");
  return 2;
}
