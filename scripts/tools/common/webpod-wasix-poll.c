/* webpod-wasix: poll on wasix-lite (common/webpod-wasix.h): wasi-libc's wasip1 ppoll (libc-bottom-half/sources/
 * ppoll.c of wasi-sdk 34, wasi-libc's license: Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT), replacing that
 * member (poll and pselect call it), with two changes for pipes and signals:
 * - a write end whose reader is gone (the runner's FD_WRITE event with EPIPE) is POLLOUT | POLLERR, as Linux has it
 *   (wasi-libc said POLLHUP, which a writer does not get);
 * - ppoll's sigmask is the mask while it waits (when the program has signals: webpod-wasix-signal.c), and a signal
 *   that interrupts the wait is EINTR (the runner's poll_oneoff answers it);
 * - a socket's event with an error or a hangup is Linux's revents (webpod-wasix-sock.c's __webpod_sock_revents: a
 *   failed connect POLLOUT | POLLERR | POLLHUP, the peer's EOF POLLIN), where a pipe's stays as above. */
#define _GNU_SOURCE
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <wasi/api.h>

/* (weak: a program without signals or sockets does not link them for poll) */
extern int sigprocmask(int, const sigset_t *restrict, sigset_t *restrict) __attribute__((__weak__));
extern int __webpod_sock_revents(int fd, int write, int error, int hangup, short *revents) __attribute__((__weak__));

static int ppoll_impl(struct pollfd *fds, size_t nfds, const struct timespec *timeout) {
  size_t maxevents = 2 * nfds + 1;
  __wasi_subscription_t subscriptions[maxevents];
  size_t nsubscriptions = 0;
  for (size_t i = 0; i < nfds; ++i) {
    struct pollfd *pollfd = &fds[i];
    if (pollfd->fd < 0) continue;
    short events = pollfd->events & ~POLLPRI;
    bool created_events = false;
    if ((events & POLLRDNORM) != 0) {
      subscriptions[nsubscriptions++] = (__wasi_subscription_t){
          .userdata = (uintptr_t)pollfd,
          .u.tag = __WASI_EVENTTYPE_FD_READ,
          .u.u.fd_read.file_descriptor = pollfd->fd,
      };
      created_events = true;
    }
    if ((events & POLLWRNORM) != 0) {
      subscriptions[nsubscriptions++] = (__wasi_subscription_t){
          .userdata = (uintptr_t)pollfd,
          .u.tag = __WASI_EVENTTYPE_FD_WRITE,
          .u.u.fd_write.file_descriptor = pollfd->fd,
      };
      created_events = true;
    }
    if (!created_events && events != 0) {
      errno = ENOSYS;
      return -1;
    }
  }
  if (timeout) {
    /* (a timeout of 0 as 1 ns, as wasix-libc's poll has it: Wasmer waits for ever on a clock of 0) */
    __wasi_timestamp_t ns = (__wasi_timestamp_t)timeout->tv_sec * 1000000000 + timeout->tv_nsec;
    subscriptions[nsubscriptions++] = (__wasi_subscription_t){
        .u.tag = __WASI_EVENTTYPE_CLOCK,
        .u.u.clock.id = __WASI_CLOCKID_REALTIME,
        .u.u.clock.timeout = ns ? ns : 1,
    };
  }
  size_t nevents;
  __wasi_event_t events[nsubscriptions];
  __wasi_errno_t error = __wasi_poll_oneoff(subscriptions, events, nsubscriptions, &nevents);
  if (error != 0) {
    errno = nsubscriptions == 0 ? ENOTSUP : error;
    return -1;
  }
  bool sock[nfds + 1];
  for (size_t i = 0; i < nfds; ++i) sock[i] = false;
  for (size_t i = 0; i < nevents; ++i) {
    const __wasi_event_t *event = &events[i];
    if (event->type != __WASI_EVENTTYPE_FD_READ && event->type != __WASI_EVENTTYPE_FD_WRITE) continue;
    struct pollfd *pollfd = (struct pollfd *)(uintptr_t)event->userdata;
    int hangup = (event->fd_readwrite.flags & __WASI_EVENTRWFLAGS_FD_READWRITE_HANGUP) != 0;
    if (event->error != __WASI_ERRNO_BADF && (event->error || hangup) && __webpod_sock_revents &&
        __webpod_sock_revents(pollfd->fd, event->type == __WASI_EVENTTYPE_FD_WRITE, event->error, hangup, &pollfd->revents)) {
      sock[pollfd - fds] = true;
    } else if (event->error == __WASI_ERRNO_BADF) {
      pollfd->revents |= POLLNVAL;
    } else if (event->error == __WASI_ERRNO_PIPE) {
      /* a reader without a writer: hangup; a writer without a reader: writable, and an error (EPIPE) */
      pollfd->revents |= event->type == __WASI_EVENTTYPE_FD_WRITE ? POLLWRNORM | POLLERR : POLLHUP;
    } else if (event->error != 0) {
      pollfd->revents |= POLLERR;
    } else if (event->type == __WASI_EVENTTYPE_FD_READ) {
      pollfd->revents |= POLLRDNORM;
      if (event->fd_readwrite.flags & __WASI_EVENTRWFLAGS_FD_READWRITE_HANGUP) pollfd->revents |= POLLHUP;
    } else {
      pollfd->revents |= POLLWRNORM;
      if (event->fd_readwrite.flags & __WASI_EVENTRWFLAGS_FD_READWRITE_HANGUP) pollfd->revents |= POLLHUP;
    }
  }
  int retval = 0;
  for (size_t i = 0; i < nfds; ++i) {
    struct pollfd *pollfd = &fds[i];
    /* POLLHUP contradicts POLLWRNORM (a pipe's; not a socket's) */
    if ((pollfd->revents & POLLHUP) != 0 && !sock[i]) pollfd->revents &= ~POLLWRNORM;
    if (pollfd->revents != 0) ++retval;
  }
  return retval;
}

static int validate_something_not_pollpri(struct pollfd *fds, size_t nfds) {
  bool has_pri_only = false, has_non_pri = false;
  for (size_t i = 0; i < nfds; ++i) {
    if (fds[i].fd < 0 || fds[i].events == 0) continue;
    if (fds[i].events & ~POLLPRI) has_non_pri = true;
    else has_pri_only = true;
  }
  if (has_pri_only && !has_non_pri) {
    errno = ENOSYS;
    return -1;
  }
  return 0;
}

int ppoll(struct pollfd *fds, nfds_t nfds, const struct timespec *timeout, const sigset_t *sigmask) {
  if (timeout && (timeout->tv_sec < 0 || timeout->tv_nsec >= 1000000000 || timeout->tv_nsec < 0)) {
    errno = EINVAL;
    return -1;
  }
  if (validate_something_not_pollpri(fds, nfds) < 0) return -1;
  for (size_t i = 0; i < nfds; ++i) fds[i].revents = 0;
  sigset_t old;
  int masked = sigmask && sigprocmask && sigprocmask(SIG_SETMASK, sigmask, &old) == 0;
  int r = ppoll_impl(fds, nfds, timeout);
  if (masked) {
    int e = errno;
    sigprocmask(SIG_SETMASK, &old, NULL);
    errno = e;
  }
  return r;
}
