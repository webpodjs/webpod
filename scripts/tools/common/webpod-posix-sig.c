/* webpod-posix's answers for the parent, its children (none: waitpid ECHILD), kill, signals and timers
 * (common/webpod-posix.h): the program itself only.
 * An archive member of their own, of just what webpod-wasix (webpod-wasix-*.c, wasix-lite's) defines too: a program
 * linked with libwebpod-wasix.a before libwebpod-posix.a gets those, and this member is not linked. */
#include <errno.h>
#include <string.h>
#include <unistd.h>
#include "include/webpod-posix.h"
#include "include/sys/wait.h"

pid_t getppid(void) { return 1; }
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
