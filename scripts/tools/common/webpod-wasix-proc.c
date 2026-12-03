/* webpod-wasix: the process on wasix-lite (common/webpod-wasix.h): its id and its parent's (proc_id, proc_parent, as a
 * host process's getpid and getppid), its user and group (root's: the pod's), and its working directory, which the
 * runner keeps too (a child's, a path a call of the runner's resolves). */
#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "webpod-wasix.h"

/* (no fork: the process's id does not change) */
static pid_t self;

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
 * refuses it, the libc's goes back to where it was. crt-cwd's change to PWD comes here too. */
int __real_chdir(const char *);

int __wrap_chdir(const char *path) {
  char *real = realpath(path, NULL);
  if (!real) return -1;
  char *was = getcwd(NULL, 0);
  if (!was) {
    free(real);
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
  return r;
}
