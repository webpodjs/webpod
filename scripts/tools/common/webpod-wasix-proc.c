/* webpod-wasix: the process on wasix-lite (common/webpod-wasix.h): its id and its parent's (proc_id, proc_parent, as a
 * host process's getpid and getppid), its user and group (root's: the pod's), and its working directory, which the
 * runner keeps too (a child's, a path a call of the runner's resolves). */
#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "webpod-wasix.h"
#ifdef _REENTRANT
#include <pthread.h>
#include <signal.h>
#endif

/* (no fork: the process's id does not change; with threads, two may store it at once, the same) */
#ifdef _REENTRANT
static _Atomic pid_t self;
#else
static pid_t self;
#endif

pid_t getpid(void) {
  if (!self) {
    uint32_t pid;
    int32_t error = __wasix_proc_id((int32_t)(intptr_t)&pid);
    if (error) {
      errno = error;
      return -1;
    }
    self = (pid_t)pid;
  }
  return self;
}

pid_t getppid(void) {
  uint32_t ppid;
  int32_t error = __wasix_proc_parent((int32_t)getpid(), (int32_t)(intptr_t)&ppid);
  if (error) {
    errno = error;
    return -1;
  }
  return (pid_t)ppid;
}

/* (weak: webpod-posix's, the same answers, where a program links it too) */
__attribute__((weak)) uid_t getuid(void) { return 0; }
__attribute__((weak)) uid_t geteuid(void) { return 0; }
__attribute__((weak)) gid_t getgid(void) { return 0; }
__attribute__((weak)) gid_t getegid(void) { return 0; }

/* chdir (linked with -Wl,--wrap=chdir: WEBPOD_WASIX_LIBS): wasi-libc's, which keeps the libc's cwd (relative paths
 * resolve from it, getcwd returns it), to the directory's real path (wasi-libc's keeps the path as given, "a/.."
 * too: getcwd's is canonical, as the kernel's), then the runner's, set to that same absolute path; if the runner
 * refuses it, the libc's goes back to where it was. crt-cwd's change to PWD comes here too.
 * With threads, one at a time (the libc's and the runner's the same), the thread's signals held meanwhile: a handler
 * that runs at a call's return runs after, and can chdir. */
int __real_chdir(const char *);

#ifdef _REENTRANT
/* (weak: a program without webpod-wasix's signals has no handler to hold) */
extern int sigprocmask(int, const sigset_t *restrict, sigset_t *restrict) __attribute__((__weak__));
static pthread_mutex_t cwd_lock = PTHREAD_MUTEX_INITIALIZER;
static _Thread_local sigset_t cwd_was;
static void cwd_hold(void) {
  sigset_t all;
  memset(&all, 0xff, sizeof all);
  if (sigprocmask) sigprocmask(SIG_SETMASK, &all, &cwd_was);
  pthread_mutex_lock(&cwd_lock);
}
static void cwd_release(void) {
  int e = errno;
  pthread_mutex_unlock(&cwd_lock);
  if (sigprocmask) sigprocmask(SIG_SETMASK, &cwd_was, NULL);
  errno = e;
}
#define CWD_HOLD() cwd_hold()
#define CWD_RELEASE() cwd_release()
#else
#define CWD_HOLD() (void)0
#define CWD_RELEASE() (void)0
#endif

int __wrap_chdir(const char *path) {
  CWD_HOLD();
  char *real = realpath(path, NULL);
  if (!real) {
    CWD_RELEASE();
    return -1;
  }
  char *was = getcwd(NULL, 0);
  if (!was) {
    free(real);
    CWD_RELEASE();
    return -1;
  }
  int r = __real_chdir(real);
  free(real);
  if (r == 0) {
    char *now = getcwd(NULL, 0);
    int32_t error = now ? __wasix_chdir((int32_t)(intptr_t)now, (int32_t)strlen(now)) : ENOMEM;
    if (error) {
      (void)__real_chdir(was);
      errno = error;
      r = -1;
    }
    free(now);
  }
  free(was);
  CWD_RELEASE();
  return r;
}
