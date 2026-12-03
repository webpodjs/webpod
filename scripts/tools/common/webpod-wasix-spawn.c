/* webpod-wasix: processes on wasix-lite (common/webpod-wasix.h): posix_spawn and posix_spawnp on proc_spawn3 (the
 * runner's spawn route: a node, wasi or guest child, or an answer), their file actions and attributes, waitpid and
 * wait on proc_join, and system and popen (/bin/sh -c: the guest's shell, through the route). posix_spawn, waitpid,
 * system and the file actions are wasix-libc's (wasix-org/wasix-libc 2025b44a: libc-top-half/musl/src/process, musl's,
 * MIT: Copyright © 2005-2020 Rich Felker, et al.), with these changes: the child starts where getcwd() says (a CHDIR
 * to the libc's cwd before the program's own actions); system passes the environment (wasix-libc's passed none);
 * waitpid writes no status it was not given one for, a death by a signal is that signal's status, and pid 0 or the
 * process's own group is any child (no process groups but the process's); popen's child is remembered here, not in
 * the FILE. POSIX_SPAWN_SETSIGMASK is taken and ignored (proc_spawn3 has no mask: a child starts with none). With
 * threads (the threads build), any thread spawns and waits (two waits for any child: one gets it); system ignores
 * SIGINT and SIGQUIT for the process while it waits, as musl's. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>
#include <wasi/api.h>
#include <wasi/libc-environ.h>
#include "webpod-wasix.h"
#ifdef _REENTRANT
#include <pthread.h>
#endif

/* musl's file actions (fdop.h): a list, the newest first */
#define FDOP_CLOSE 1
#define FDOP_DUP2 2
#define FDOP_OPEN 3
#define FDOP_CHDIR 4
#define FDOP_FCHDIR 5
struct fdop {
  struct fdop *next, *prev;
  int cmd, fd, srcfd, oflag;
  mode_t mode;
  char path[];
};

int posix_spawn_file_actions_init(posix_spawn_file_actions_t *fa) {
  fa->__actions = 0;
  return 0;
}
int posix_spawn_file_actions_destroy(posix_spawn_file_actions_t *fa) {
  struct fdop *op = fa->__actions, *next;
  while (op) {
    next = op->next;
    free(op);
    op = next;
  }
  return 0;
}
static int add(posix_spawn_file_actions_t *fa, struct fdop *op) {
  if ((op->next = fa->__actions)) op->next->prev = op;
  op->prev = 0;
  fa->__actions = op;
  return 0;
}
int posix_spawn_file_actions_addclose(posix_spawn_file_actions_t *fa, int fd) {
  if (fd < 0) return EBADF;
  struct fdop *op = malloc(sizeof *op);
  if (!op) return ENOMEM;
  op->cmd = FDOP_CLOSE;
  op->fd = fd;
  return add(fa, op);
}
int posix_spawn_file_actions_adddup2(posix_spawn_file_actions_t *fa, int srcfd, int fd) {
  if (srcfd < 0 || fd < 0) return EBADF;
  struct fdop *op = malloc(sizeof *op);
  if (!op) return ENOMEM;
  op->cmd = FDOP_DUP2;
  op->srcfd = srcfd;
  op->fd = fd;
  return add(fa, op);
}
int posix_spawn_file_actions_addopen(posix_spawn_file_actions_t *restrict fa, int fd, const char *restrict path, int flags, mode_t mode) {
  if (fd < 0) return EBADF;
  struct fdop *op = malloc(sizeof *op + strlen(path) + 1);
  if (!op) return ENOMEM;
  op->cmd = FDOP_OPEN;
  op->fd = fd;
  op->oflag = flags;
  op->mode = mode;
  strcpy(op->path, path);
  return add(fa, op);
}
int posix_spawn_file_actions_addchdir_np(posix_spawn_file_actions_t *restrict fa, const char *restrict path) {
  struct fdop *op = malloc(sizeof *op + strlen(path) + 1);
  if (!op) return ENOMEM;
  op->cmd = FDOP_CHDIR;
  op->fd = -1;
  strcpy(op->path, path);
  return add(fa, op);
}
int posix_spawn_file_actions_addfchdir_np(posix_spawn_file_actions_t *fa, int fd) {
  if (fd < 0) return EBADF;
  struct fdop *op = malloc(sizeof *op);
  if (!op) return ENOMEM;
  op->cmd = FDOP_FCHDIR;
  op->fd = fd;
  return add(fa, op);
}

int posix_spawnattr_init(posix_spawnattr_t *attr) {
  *attr = (posix_spawnattr_t){0};
  return 0;
}
int posix_spawnattr_destroy(posix_spawnattr_t *attr) {
  (void)attr;
  return 0;
}
int posix_spawnattr_setflags(posix_spawnattr_t *attr, short flags) {
  const unsigned all = POSIX_SPAWN_RESETIDS | POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK |
                       POSIX_SPAWN_USEVFORK | POSIX_SPAWN_SETSID;
  if ((unsigned short)flags & ~all) return EINVAL;
  attr->__flags = flags;
  return 0;
}
int posix_spawnattr_getflags(const posix_spawnattr_t *restrict attr, short *restrict flags) {
  *flags = attr->__flags;
  return 0;
}
int posix_spawnattr_setpgroup(posix_spawnattr_t *attr, pid_t pgrp) {
  attr->__pgrp = pgrp;
  return 0;
}
int posix_spawnattr_getpgroup(const posix_spawnattr_t *restrict attr, pid_t *restrict pgrp) {
  *pgrp = attr->__pgrp;
  return 0;
}
int posix_spawnattr_setsigmask(posix_spawnattr_t *restrict attr, const sigset_t *restrict mask) {
  attr->__mask = *mask;
  return 0;
}
int posix_spawnattr_getsigmask(const posix_spawnattr_t *restrict attr, sigset_t *restrict mask) {
  *mask = attr->__mask;
  return 0;
}
int posix_spawnattr_setsigdefault(posix_spawnattr_t *restrict attr, const sigset_t *restrict def) {
  attr->__def = *def;
  return 0;
}
int posix_spawnattr_getsigdefault(const posix_spawnattr_t *restrict attr, sigset_t *restrict def) {
  *def = attr->__def;
  return 0;
}

static size_t count(char *const *v) {
  size_t n = 0;
  if (v)
    while (v[n]) n++;
  return n;
}

/* One fd operation of proc_spawn3's, an open's rights as wasi-libc's openat has them. */
static wasix_fd_op_t fd_op(const struct fdop *op) {
  wasix_fd_op_t w = {0};
  switch (op->cmd) {
    case FDOP_CLOSE: w.cmd = WASIX_FD_OP_CLOSE; break;
    case FDOP_DUP2: w.cmd = WASIX_FD_OP_DUP2; break;
    case FDOP_OPEN: w.cmd = WASIX_FD_OP_OPEN; break;
    case FDOP_CHDIR: w.cmd = WASIX_FD_OP_CHDIR; break;
    default: w.cmd = WASIX_FD_OP_FCHDIR; break;
  }
  w.fd = op->fd;
  w.src_fd = op->cmd == FDOP_DUP2 ? op->srcfd : 0;
  if (op->cmd == FDOP_OPEN || op->cmd == FDOP_CHDIR) {
    w.path = op->path;
    w.path_len = strlen(op->path);
  }
  if (op->cmd == FDOP_OPEN) {
    int oflag = op->oflag;
    w.dirflags = (oflag & O_NOFOLLOW) ? 0 : __WASI_LOOKUPFLAGS_SYMLINK_FOLLOW;
    w.fdflags = oflag & 0xfff;
    w.oflags = (oflag >> 12) & 0xfff;
    w.fdflagsext = (oflag & O_CLOEXEC) ? WASIX_FDFLAGSEXT_CLOEXEC : 0;
    uint64_t rights = ~(uint64_t)(__WASI_RIGHTS_FD_DATASYNC | __WASI_RIGHTS_FD_READ | __WASI_RIGHTS_FD_WRITE |
                                  __WASI_RIGHTS_FD_ALLOCATE | __WASI_RIGHTS_FD_READDIR | __WASI_RIGHTS_FD_FILESTAT_SET_SIZE);
    switch (oflag & O_ACCMODE) {
      case O_RDONLY: case O_RDWR: case O_WRONLY:
        if (oflag & O_RDONLY) rights |= __WASI_RIGHTS_FD_READ | __WASI_RIGHTS_FD_READDIR;
        if (oflag & O_WRONLY)
          rights |= __WASI_RIGHTS_FD_DATASYNC | __WASI_RIGHTS_FD_WRITE | __WASI_RIGHTS_FD_ALLOCATE | __WASI_RIGHTS_FD_FILESTAT_SET_SIZE;
        break;
    }
    w.fs_rights_base = w.fs_rights_inheriting = rights;
  }
  return w;
}

static int spawn(pid_t *restrict res, const char *restrict path, const posix_spawn_file_actions_t *fa,
                 const posix_spawnattr_t *restrict attr, char *const argv[restrict], char *const envp[restrict], int search) {
  static const posix_spawnattr_t none;
  if (!attr) attr = &none;
  /* the child's cwd, then the program's actions in the order it added them */
  char *cwd = getcwd(NULL, 0);
  if (!cwd) return errno;
  size_t n = 1;
  struct fdop *last = fa ? fa->__actions : 0;
  if (last) {
    n++;
    while (last->next) {
      last = last->next;
      n++;
    }
  }
  wasix_fd_op_t *ops = calloc(n, sizeof *ops);
  wasix_signal_disposition_t *sigs = calloc(2 * _NSIG, sizeof *sigs);
  if (!ops || !sigs) {
    free(cwd);
    free(ops);
    free(sigs);
    return ENOMEM;
  }
  ops[0] = (wasix_fd_op_t){.cmd = WASIX_FD_OP_CHDIR, .fd = (uint32_t)-1, .path = cwd, .path_len = strlen(cwd)};
  size_t i = 1;
  for (struct fdop *op = last; op; op = op->prev) ops[i++] = fd_op(op);
  /* what the process ignores stays ignored in the child; POSIX_SPAWN_SETSIGDEF's go back to the default */
  size_t nsigs = 0;
  for (int sig = 1; sig < _NSIG; sig++) {
    struct sigaction now;
    int def = (attr->__flags & POSIX_SPAWN_SETSIGDEF) && sigismember(&attr->__def, sig) == 1;
    if (def) sigs[nsigs++] = (wasix_signal_disposition_t){(uint8_t)sig, WASIX_DISPOSITION_DEFAULT};
    else if (sigaction(sig, NULL, &now) == 0 && now.sa_handler == SIG_IGN)
      sigs[nsigs++] = (wasix_signal_disposition_t){(uint8_t)sig, WASIX_DISPOSITION_IGNORE};
  }
  const char *search_path = "";
  if (search && !(search_path = getenv("PATH"))) search_path = "/usr/local/bin:/bin:/usr/bin";
  uint32_t pid = 0;
  int32_t error = __wasix_proc_spawn3((int32_t)(intptr_t)path, (int32_t)strlen(path), (int32_t)(intptr_t)argv, (int32_t)count(argv),
                                      (int32_t)(intptr_t)envp, (int32_t)count(envp), (int32_t)(intptr_t)ops, (int32_t)n,
                                      (int32_t)(intptr_t)sigs, (int32_t)nsigs, search, (int32_t)(intptr_t)search_path,
                                      (int32_t)strlen(search_path), (int32_t)(intptr_t)&pid);
  free(cwd);
  free(ops);
  free(sigs);
  if (!error && res) *res = (pid_t)pid;
  return error;
}

int posix_spawn(pid_t *restrict res, const char *restrict path, const posix_spawn_file_actions_t *fa,
                const posix_spawnattr_t *restrict attr, char *const argv[restrict], char *const envp[restrict]) {
  return spawn(res, path, fa, attr, argv, envp, 0);
}
int posix_spawnp(pid_t *restrict res, const char *restrict file, const posix_spawn_file_actions_t *fa,
                 const posix_spawnattr_t *restrict attr, char *const argv[restrict], char *const envp[restrict]) {
  return spawn(res, file, fa, attr, argv, envp, !strchr(file, '/'));
}

pid_t waitpid(pid_t pid, int *status, int options) {
  if (options & ~(WNOHANG | WUNTRACED)) {
    errno = EINVAL;
    return -1;
  }
  wasix_option_pid_t who = {WASIX_OPTION_NONE, 0};
  if (pid > 0) who = (wasix_option_pid_t){WASIX_OPTION_SOME, (uint32_t)pid};
  else if (pid < -1 && -pid != getpid()) {
    /* (another process group: there is none but the process's) */
    errno = ECHILD;
    return -1;
  }
  uint32_t flags = (options & WNOHANG ? WASIX_JOIN_NON_BLOCKING : 0) | (options & WUNTRACED ? WASIX_JOIN_WAKE_STOPPED : 0);
  wasix_join_status_t st = {0};
  int32_t error = __wasix_proc_join((int32_t)(intptr_t)&who, (int32_t)flags, (int32_t)(intptr_t)&st);
  if (error) {
    errno = error;
    return -1;
  }
  /* (the runner answers ECHILD when there is no such child; with WNOHANG, NOTHING when none has ended yet) */
  if (st.tag == WASIX_JOIN_NOTHING) {
    if (options & WNOHANG) return 0;
    errno = ECHILD;
    return -1;
  }
  if (who.tag != WASIX_OPTION_SOME) {
    errno = ECHILD;
    return -1;
  }
  int s = 0;
  if (st.tag == WASIX_JOIN_EXIT_NORMAL) s = (st.code & 0xff) << 8;
  else if (st.tag == WASIX_JOIN_EXIT_SIGNAL) s = st.sig & 0x7f;
  else if (st.tag == WASIX_JOIN_STOPPED) s = ((st.code & 0xff) << 8) | 0x7f;
  if (status) *status = s;
  return (pid_t)who.pid;
}

pid_t wait(int *status) { return waitpid(-1, status, 0); }

int system(const char *cmd) {
  if (!cmd) return 1;
  pid_t pid;
  sigset_t old, reset;
  struct sigaction sa = {.sa_handler = SIG_IGN}, oldint, oldquit;
  int status = -1, ret;
  posix_spawnattr_t attr;
  sigaction(SIGINT, &sa, &oldint);
  sigaction(SIGQUIT, &sa, &oldquit);
  sigemptyset(&sa.sa_mask);
  sigaddset(&sa.sa_mask, SIGCHLD);
  sigprocmask(SIG_BLOCK, &sa.sa_mask, &old);
  sigemptyset(&reset);
  if (oldint.sa_handler != SIG_IGN) sigaddset(&reset, SIGINT);
  if (oldquit.sa_handler != SIG_IGN) sigaddset(&reset, SIGQUIT);
  posix_spawnattr_init(&attr);
  posix_spawnattr_setsigmask(&attr, &old);
  posix_spawnattr_setsigdefault(&attr, &reset);
  posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK);
  ret = posix_spawn(&pid, "/bin/sh", 0, &attr, (char *[]){"sh", "-c", (char *)cmd, 0}, __wasilibc_get_environ());
  posix_spawnattr_destroy(&attr);
  if (!ret)
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR);
  sigaction(SIGINT, &oldint, NULL);
  sigaction(SIGQUIT, &oldquit, NULL);
  sigprocmask(SIG_SETMASK, &old, NULL);
  if (ret) errno = ret;
  return status;
}

/* popen's children, by their FILE (wasix-libc keeps it in the FILE: wasi-libc's FILE is not ours to change); with
 * threads, the list under a lock */
static struct popened {
  FILE *f;
  pid_t pid;
  struct popened *next;
} *popened;
#ifdef _REENTRANT
static pthread_mutex_t popened_lock = PTHREAD_MUTEX_INITIALIZER;
#define POPENED_LOCK() pthread_mutex_lock(&popened_lock)
#define POPENED_UNLOCK() pthread_mutex_unlock(&popened_lock)
#else
#define POPENED_LOCK() (void)0
#define POPENED_UNLOCK() (void)0
#endif

FILE *popen(const char *cmd, const char *mode) {
  int p[2], op, e;
  pid_t pid;
  FILE *f;
  posix_spawn_file_actions_t fa;
  struct popened *entry = malloc(sizeof *entry);
  if (!entry) return NULL;
  if (*mode == 'r') op = 0;
  else if (*mode == 'w') op = 1;
  else {
    free(entry);
    errno = EINVAL;
    return NULL;
  }
  if (pipe2(p, O_CLOEXEC)) {
    free(entry);
    return NULL;
  }
  f = fdopen(p[op], mode);
  if (!f) {
    close(p[0]);
    close(p[1]);
    free(entry);
    return NULL;
  }
  /* the child's end of the pipe already where it goes (0 or 1): moved, to take its close-on-exec off in the child only */
  if (p[1 - op] == 1 - op) {
    int tmp = fcntl(1 - op, F_DUPFD_CLOEXEC, 0);
    if (tmp < 0) {
      e = errno;
      goto fail;
    }
    close(p[1 - op]);
    p[1 - op] = tmp;
  }
  e = ENOMEM;
  if (!posix_spawn_file_actions_init(&fa)) {
    if (!posix_spawn_file_actions_adddup2(&fa, p[1 - op], 1 - op)) {
      if (!(e = posix_spawn(&pid, "/bin/sh", &fa, 0, (char *[]){"sh", "-c", (char *)cmd, 0}, __wasilibc_get_environ()))) {
        posix_spawn_file_actions_destroy(&fa);
        if (!strchr(mode, 'e')) fcntl(p[op], F_SETFD, 0);
        close(p[1 - op]);
        POPENED_LOCK();
        *entry = (struct popened){f, pid, popened};
        popened = entry;
        POPENED_UNLOCK();
        return f;
      }
    }
    posix_spawn_file_actions_destroy(&fa);
  }
fail:
  fclose(f);
  close(p[1 - op]);
  free(entry);
  errno = e;
  return NULL;
}

int pclose(FILE *f) {
  POPENED_LOCK();
  struct popened **at = &popened;
  while (*at && (*at)->f != f) at = &(*at)->next;
  if (!*at) {
    POPENED_UNLOCK();
    errno = ECHILD;
    return -1;
  }
  struct popened *entry = *at;
  *at = entry->next;
  POPENED_UNLOCK();
  pid_t pid = entry->pid;
  free(entry);
  int status;
  fclose(f);
  while (waitpid(pid, &status, 0) < 0)
    if (errno != EINTR) return -1;
  return status;
}
