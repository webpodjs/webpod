/* webpod-wasix: file descriptors on wasix-lite (common/webpod-wasix.h): dup, dup2, dup3, pipe, pipe2, and fcntl with
 * F_DUPFD, F_DUPFD_CLOEXEC, F_GETFD and F_SETFD, where wasi-libc's wasip1 target fails (ENOTSUP, EINVAL). Each
 * function here replaces all of a wasi-libc member (dup.c: dup, dup2, dup3; pipe.c: pipe, pipe2; fcntl.c: fcntl), so
 * that member is not linked. */
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <unistd.h>
#include <wasi/api.h>
#include "webpod-wasix.h"

static int fail(int32_t error) {
  errno = error;
  return -1;
}

int dup(int fd) {
  int32_t newfd;
  int32_t error = __wasix_fd_dup(fd, (int32_t)(intptr_t)&newfd);
  return error ? fail(error) : newfd;
}

/* fd_dup2 is F_DUPFD's: the lowest free fd from min_result_fd (wasix_32v1's "min_result_fd"); after newfd is closed
 * (a single thread: nothing takes it meanwhile), that is newfd. Not fd_renumber, which preview 1 has move the fd. With
 * threads, another thread's open may take newfd meanwhile: then EBUSY, as Linux's dup2 in that race. */
static int dup_onto(int fd, int newfd, int cloexec) {
  if (newfd < 0) return fail(EBADF);
  int32_t flags;
  if (__wasix_fd_fdflags_get(fd, (int32_t)(intptr_t)&flags)) return fail(EBADF);
  (void)__wasi_fd_close(newfd);
  int32_t got;
  int32_t error = __wasix_fd_dup2(fd, newfd, cloexec, (int32_t)(intptr_t)&got);
  if (error) return fail(error);
  if (got != newfd) {
    (void)__wasi_fd_close(got);
    return fail(EBUSY);
  }
  return newfd;
}

int dup2(int fd, int newfd) {
  if (fd == newfd) {
    int32_t flags;
    return __wasix_fd_fdflags_get(fd, (int32_t)(intptr_t)&flags) ? fail(EBADF) : newfd;
  }
  return dup_onto(fd, newfd, 0);
}

int __dup3(int fd, int newfd, int flags) {
  if (flags & ~O_CLOEXEC) return fail(EINVAL);
  if (fd == newfd) return fail(EINVAL);
  return dup_onto(fd, newfd, !!(flags & O_CLOEXEC));
}
__attribute__((__weak__, __alias__("__dup3"))) int dup3(int, int, int);

int pipe2(int fd[2], int flags) {
  if (flags & ~(O_CLOEXEC | O_NONBLOCK)) return fail(EINVAL);
  int32_t r, w;
  int32_t error = __wasix_fd_pipe((int32_t)(intptr_t)&r, (int32_t)(intptr_t)&w);
  if (error) return fail(error);
  if ((flags & O_CLOEXEC) && ((error = __wasix_fd_fdflags_set(r, WASIX_FDFLAGSEXT_CLOEXEC)) ||
                              (error = __wasix_fd_fdflags_set(w, WASIX_FDFLAGSEXT_CLOEXEC))))
    goto close;
  if ((flags & O_NONBLOCK) && ((error = __wasi_fd_fdstat_set_flags(r, __WASI_FDFLAGS_NONBLOCK)) ||
                               (error = __wasi_fd_fdstat_set_flags(w, __WASI_FDFLAGS_NONBLOCK))))
    goto close;
  fd[0] = r;
  fd[1] = w;
  return 0;
close:
  (void)__wasi_fd_close(r);
  (void)__wasi_fd_close(w);
  return fail(error);
}

int pipe(int fd[2]) { return pipe2(fd, 0); }

/* F_GETFL, F_SETFL and the locks as wasi-libc's (wasi-sdk 34's cloudlibc fcntl.c, BSD-2-Clause, Copyright (c)
 * 2015-2016 Nuxi, https://nuxi.nl/): the access mode from the rights, the WASI fdflags; no advisory record locks. Its
 * F_GETFD said FD_CLOEXEC always and F_SETFD did nothing: here they are the fd's flag. */
int fcntl(int fd, int cmd, ...) {
  va_list ap;
  int arg = 0;
  if (cmd == F_SETFD || cmd == F_SETFL || cmd == F_DUPFD || cmd == F_DUPFD_CLOEXEC) {
    va_start(ap, cmd);
    arg = va_arg(ap, int);
    va_end(ap);
  }
  int32_t error;
  switch (cmd) {
    case F_GETFD: {
      int32_t flags = 0;
      if ((error = __wasix_fd_fdflags_get(fd, (int32_t)(intptr_t)&flags))) return fail(error);
      return flags & WASIX_FDFLAGSEXT_CLOEXEC ? FD_CLOEXEC : 0;
    }
    case F_SETFD:
      if ((error = __wasix_fd_fdflags_set(fd, arg & FD_CLOEXEC ? WASIX_FDFLAGSEXT_CLOEXEC : 0))) return fail(error);
      return 0;
    case F_DUPFD:
    case F_DUPFD_CLOEXEC: {
      if (arg < 0) return fail(EINVAL);
      int32_t newfd;
      if ((error = __wasix_fd_dup2(fd, arg, cmd == F_DUPFD_CLOEXEC, (int32_t)(intptr_t)&newfd))) return fail(error);
      return newfd;
    }
    case F_GETFL: {
      __wasi_fdstat_t fds;
      if ((error = __wasi_fd_fdstat_get(fd, &fds))) return fail(error);
      int oflags = fds.fs_flags;
      if (fds.fs_rights_base & (__WASI_RIGHTS_FD_READ | __WASI_RIGHTS_FD_READDIR))
        oflags |= fds.fs_rights_base & __WASI_RIGHTS_FD_WRITE ? O_RDWR : O_RDONLY;
      else if (fds.fs_rights_base & __WASI_RIGHTS_FD_WRITE)
        oflags |= O_WRONLY;
      else
        oflags |= O_SEARCH;
      return oflags;
    }
    case F_SETFL:
      if ((error = __wasi_fd_fdstat_set_flags(fd, arg & 0xfff))) return fail(error);
      return 0;
    case F_GETLK:
    case F_SETLK:
    case F_SETLKW:
      return fail(ENOTSUP);
    default:
      return fail(EINVAL);
  }
}
