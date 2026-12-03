/* The rest of webpod-posix (webpod-posix.c: system()), for the programs that call more of POSIX than wasi-libc has and
 * are built with its declarations (common/include: webpod-posix.h, pwd.h, grp.h, sys/wait.h, termios.h): the answers
 * of a single-user system (root) without processes, signals from outside, timers or a terminal, never a pretended
 * success. Its own archive member: programs that only call system() link what they did. */
#include <errno.h>
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include "include/webpod-posix.h"
#include "include/pwd.h"
#include "include/grp.h"
#include "include/sys/wait.h"
#include "include/termios.h"

uid_t getuid(void) { return 0; }
uid_t geteuid(void) { return 0; }
gid_t getgid(void) { return 0; }
gid_t getegid(void) { return 0; }
pid_t getppid(void) { return 1; }
pid_t getpgid(pid_t pid) {
  if (pid && pid != getpid()) { errno = ESRCH; return -1; }
  return getpid();
}
pid_t getpgrp(void) { return getpid(); }
pid_t tcgetpgrp(int fd) { (void)fd; errno = ENOTTY; return -1; }

static struct passwd root = { "root", "x", 0, 0, "root", "/root", "/bin/sh" };
struct passwd *getpwuid(uid_t uid) {
  if (uid != 0) return NULL;
  const char *home = getenv("HOME");
  root.pw_dir = home && *home ? (char *)home : "/root";
  return &root;
}
struct passwd *getpwnam(const char *name) { return strcmp(name, "root") ? NULL : getpwuid(0); }
struct group *getgrgid(gid_t gid) { (void)gid; return NULL; }
struct group *getgrnam(const char *name) { (void)name; return NULL; }

mode_t umask(mode_t mask) { (void)mask; return 022; }

/* A template ends with XXXXXX, which each try replaces with random characters. */
static int template_ok(const char *t) {
  size_t n = strlen(t);
  if (n >= 6 && !memcmp(t + n - 6, "XXXXXX", 6)) return 1;
  errno = EINVAL;
  return 0;
}
static void randomize(char *t) {
  static const char chars[] = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  for (char *p = t + strlen(t) - 6; *p; p++) *p = chars[arc4random_uniform(sizeof chars - 1)];
}
int mkostemp(char *t, int flags) {
  if (!template_ok(t)) return -1;
  for (int i = 0; i < 100; i++) {
    randomize(t);
    int fd = open(t, O_RDWR | O_CREAT | O_EXCL | (flags & ~O_ACCMODE), 0600);
    if (fd >= 0 || errno != EEXIST) return fd;
  }
  return -1;
}
int mkstemp(char *t) { return mkostemp(t, 0); }
char *mkdtemp(char *t) {
  if (!template_ok(t)) return NULL;
  for (int i = 0; i < 100; i++) {
    randomize(t);
    if (mkdir(t, 0700) == 0) return t;
    if (errno != EEXIST) return NULL;
  }
  return NULL;
}

pid_t fork(void) { errno = ENOSYS; return -1; }
int execve(const char *path, char *const argv[], char *const envp[]) { (void)path; (void)argv; (void)envp; errno = ENOSYS; return -1; }
int execv(const char *path, char *const argv[]) { return execve(path, argv, NULL); }
int execvp(const char *file, char *const argv[]) { return execve(file, argv, NULL); }
int execl(const char *path, const char *arg, ...) { (void)arg; return execve(path, NULL, NULL); }
int execlp(const char *file, const char *arg, ...) { (void)arg; return execve(file, NULL, NULL); }
pid_t waitpid(pid_t pid, int *status, int options) { (void)pid; (void)status; (void)options; errno = ECHILD; return -1; }
pid_t wait(int *status) { return waitpid(-1, status, 0); }
/* The program itself (raise); there is no other process it could signal. */
int kill(pid_t pid, int sig) {
  if (pid == 0 || pid == getpid()) return sig ? raise(sig) : 0;
  errno = ESRCH;
  return -1;
}

int sigaction(int sig, const struct sigaction *restrict act, struct sigaction *restrict old) {
  void (*prev)(int);
  if (act) prev = signal(sig, act->sa_handler);
  else if ((prev = signal(sig, SIG_DFL)) != SIG_ERR) signal(sig, prev);
  if (prev == SIG_ERR) return -1;
  if (old) { memset(old, 0, sizeof *old); old->sa_handler = prev; }
  return 0;
}
/* Nothing is delivered asynchronously (only raise), so there is nothing to block. */
int sigprocmask(int how, const sigset_t *restrict set, sigset_t *restrict old) {
  (void)how; (void)set;
  if (old) memset(old, 0, sizeof *old);
  return 0;
}
static int sigbit(int sig, size_t *byte, unsigned char *bit) {
  if (sig <= 0 || (size_t)(sig - 1) >= 8 * sizeof(sigset_t)) { errno = EINVAL; return -1; }
  *byte = (size_t)(sig - 1) / 8;
  *bit = (unsigned char)(1u << ((sig - 1) % 8));
  return 0;
}
int sigemptyset(sigset_t *s) { memset(s, 0, sizeof *s); return 0; }
int sigfillset(sigset_t *s) { memset(s, 0xff, sizeof *s); return 0; }
int sigaddset(sigset_t *s, int sig) { size_t i; unsigned char b; if (sigbit(sig, &i, &b)) return -1; ((unsigned char *)s)[i] |= b; return 0; }
int sigdelset(sigset_t *s, int sig) { size_t i; unsigned char b; if (sigbit(sig, &i, &b)) return -1; ((unsigned char *)s)[i] &= (unsigned char)~b; return 0; }
int sigismember(const sigset_t *s, int sig) { size_t i; unsigned char b; if (sigbit(sig, &i, &b)) return -1; return !!(((const unsigned char *)s)[i] & b); }

unsigned alarm(unsigned seconds) { (void)seconds; return 0; }
int setitimer(int which, const struct itimerval *restrict value, struct itimerval *restrict old) {
  (void)which; (void)value; (void)old;
  errno = ENOSYS;
  return -1;
}

#undef chdir
int webpod_chdir(const char *path) {
  char *real = realpath(path, NULL);
  if (!real) return -1;
  int r = chdir(real);
  free(real);
  return r;
}

char *getpass(const char *prompt) { (void)prompt; errno = ENOTTY; return NULL; }
int tcgetattr(int fd, struct termios *t) { (void)fd; (void)t; errno = ENOTTY; return -1; }
int tcsetattr(int fd, int action, const struct termios *t) { (void)fd; (void)action; (void)t; errno = ENOTTY; return -1; }
