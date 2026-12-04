/* webpod-wasix: sockets on wasix-lite (common/webpod-wasix.h, docs/design/wasix-lite.md §2.3): socket, bind, listen,
 * accept, accept4, connect, shutdown, getsockname, getpeername, send, recv, sendto, recvfrom, setsockopt and
 * getsockopt, where wasi-libc's wasip1 target has none or preview 1's (accept on sock_accept, recv, send, shutdown;
 * getsockopt with SO_TYPE alone). Each function here replaces all of a wasi-libc member (accept-wasip1.c: accept,
 * accept4; recv.c, send.c, shutdown.c, getsockopt.c), so that member is not linked. As wasix-libc's (wasix-org/
 * wasix-libc 2025b44a: libc-bottom-half/cloudlibc/src/libc/sys/socket, common/net.h; BSD-2-Clause, Copyright (c)
 * 2015-2017 Nuxi, https://nuxi.nl/), with wasi-libc's wasip1 values of the constants turned into wasix_32v1's at each
 * call, and as Linux has them: accept4's SOCK_CLOEXEC, send's SIGPIPE (MSG_NOSIGNAL), errors' names; no probe of the
 * runner's byte order of a port (wasix-libc's is_wasi_port_ok binds a socket to port 9000). */
#define _GNU_SOURCE
#include <errno.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/un.h>
#include <wasi/api.h>
#include "webpod-wasix.h"

static int fail(int32_t error) {
  errno = error;
  return -1;
}

/* A socket address as wasix_32v1's, from the program's (bind, connect, sendto). */
static int to_wasix(const struct sockaddr *addr, socklen_t len, wasix_addr_port_t *out) {
  memset(out, 0, sizeof *out);
  if (!addr || len < (socklen_t)sizeof(sa_family_t)) return EINVAL;
  switch (addr->sa_family) {
    case AF_INET: {
      if (len < (socklen_t)sizeof(struct sockaddr_in)) return EINVAL;
      const struct sockaddr_in *in = (const struct sockaddr_in *)addr;
      out->tag = WASIX_AF_INET4;
      out->u.inet4.port = ntohs(in->sin_port);
      memcpy(out->u.inet4.addr, &in->sin_addr, 4);
      return 0;
    }
    case AF_INET6: {
      if (len < (socklen_t)sizeof(struct sockaddr_in6)) return EINVAL;
      const struct sockaddr_in6 *in6 = (const struct sockaddr_in6 *)addr;
      out->tag = WASIX_AF_INET6;
      out->u.inet6.port = ntohs(in6->sin6_port);
      memcpy(out->u.inet6.addr, &in6->sin6_addr, 16);
      out->u.inet6.flow_info1 = in6->sin6_flowinfo >> 16;
      out->u.inet6.flow_info0 = in6->sin6_flowinfo & 0xffff;
      out->u.inet6.scope_id1 = in6->sin6_scope_id >> 16;
      out->u.inet6.scope_id0 = in6->sin6_scope_id & 0xffff;
      return 0;
    }
    case AF_UNIX: {
      /* up to the whole struct's length, the path up to its NUL, as Linux takes it */
      if (len <= offsetof(struct sockaddr_un, sun_path) || len > sizeof(struct sockaddr_un)) return EINVAL;
      size_t n = len - offsetof(struct sockaddr_un, sun_path);
      if (n > sizeof ((struct sockaddr_un *)0)->sun_path) n = sizeof ((struct sockaddr_un *)0)->sun_path;
      const char *path = ((const struct sockaddr_un *)addr)->sun_path;
      n = strnlen(path, n);
      if (n >= sizeof out->u.unix_path) return EINVAL;
      out->tag = WASIX_AF_UNIX;
      memcpy(out->u.unix_path, path, n);
      return 0;
    }
    default:
      return EAFNOSUPPORT;
  }
}

/* The program's socket address from wasix_32v1's (accept, getsockname, getpeername, recvfrom): at most *len bytes of
 * it, and *len its whole length, as Linux's. */
static void from_wasix(const wasix_addr_port_t *w, struct sockaddr *addr, socklen_t *len) {
  if (!addr || !len) return;
  union {
    struct sockaddr sa;
    struct sockaddr_in in;
    struct sockaddr_in6 in6;
    struct sockaddr_un un;
  } a;
  socklen_t n;
  memset(&a, 0, sizeof a);
  switch (w->tag) {
    case WASIX_AF_INET4:
      a.in.sin_family = AF_INET;
      a.in.sin_port = htons(w->u.inet4.port);
      memcpy(&a.in.sin_addr, w->u.inet4.addr, 4);
      n = sizeof a.in;
      break;
    case WASIX_AF_INET6:
      a.in6.sin6_family = AF_INET6;
      a.in6.sin6_port = htons(w->u.inet6.port);
      memcpy(&a.in6.sin6_addr, w->u.inet6.addr, 16);
      a.in6.sin6_flowinfo = (uint32_t)w->u.inet6.flow_info1 << 16 | w->u.inet6.flow_info0;
      a.in6.sin6_scope_id = (uint32_t)w->u.inet6.scope_id1 << 16 | w->u.inet6.scope_id0;
      n = sizeof a.in6;
      break;
    case WASIX_AF_UNIX: {
      size_t l = strnlen(w->u.unix_path, sizeof w->u.unix_path - 1);
      a.un.sun_family = AF_UNIX;
      memcpy(a.un.sun_path, w->u.unix_path, l);
      /* Linux's length of a bound path counts its NUL; an unnamed socket's is the family's alone */
      n = offsetof(struct sockaddr_un, sun_path) + (l ? l + 1 : 0);
      break;
    }
    default:
      a.sa.sa_family = AF_UNSPEC;
      n = sizeof(sa_family_t);
  }
  memcpy(addr, &a, *len < n ? *len : n);
  *len = n;
}

int socket(int domain, int type, int protocol) {
  int flags = type & (SOCK_NONBLOCK | SOCK_CLOEXEC);
  int af, st;
  switch (domain) {
    case AF_INET: af = WASIX_AF_INET4; break;
    case AF_INET6: af = WASIX_AF_INET6; break;
    case AF_UNIX: af = WASIX_AF_UNIX; break;
    default: return fail(EAFNOSUPPORT);
  }
  switch (type & ~(SOCK_NONBLOCK | SOCK_CLOEXEC)) {
    case SOCK_STREAM: st = WASIX_SOCK_STREAM; break;
    case SOCK_DGRAM: st = WASIX_SOCK_DGRAM; break;
    case SOCK_RAW: st = WASIX_SOCK_RAW; break;
    case SOCK_SEQPACKET: st = WASIX_SOCK_SEQPACKET; break;
    default: return fail(EINVAL);
  }
  /* an IP socket's protocol, as Linux takes 0: TCP for a stream, UDP for datagrams (wasix-libc's) */
  if (!protocol && af != WASIX_AF_UNIX) protocol = st == WASIX_SOCK_STREAM ? IPPROTO_TCP : st == WASIX_SOCK_DGRAM ? IPPROTO_UDP : 0;
  int32_t fd;
  int32_t error = __wasix_sock_open(af, st, protocol, (int32_t)(intptr_t)&fd);
  if (error) return fail(error);
  if ((flags & SOCK_NONBLOCK) && (error = __wasi_fd_fdstat_set_flags(fd, __WASI_FDFLAGS_NONBLOCK))) goto close;
  if ((flags & SOCK_CLOEXEC) && (error = __wasix_fd_fdflags_set(fd, WASIX_FDFLAGSEXT_CLOEXEC))) goto close;
  return fd;
close:
  (void)__wasi_fd_close(fd);
  return fail(error);
}

int bind(int fd, const struct sockaddr *addr, socklen_t len) {
  wasix_addr_port_t w;
  int32_t error = to_wasix(addr, len, &w);
  if (!error) error = __wasix_sock_bind(fd, (int32_t)(intptr_t)&w);
  return error ? fail(error) : 0;
}

int listen(int fd, int backlog) {
  int32_t error = __wasix_sock_listen(fd, backlog < 0 ? SOMAXCONN : backlog);
  return error ? fail(error) : 0;
}

int connect(int fd, const struct sockaddr *addr, socklen_t len) {
  wasix_addr_port_t w;
  int32_t error = to_wasix(addr, len, &w);
  if (!error) error = __wasix_sock_connect(fd, (int32_t)(intptr_t)&w);
  return error ? fail(error) : 0;
}

int accept4(int fd, struct sockaddr *__restrict addr, socklen_t *__restrict len, int flags) {
  if (flags & ~(SOCK_NONBLOCK | SOCK_CLOEXEC)) return fail(EINVAL);
  int32_t conn;
  wasix_addr_port_t peer;
  memset(&peer, 0, sizeof peer);
  int32_t error = __wasix_sock_accept_v2(fd, flags & SOCK_NONBLOCK ? __WASI_FDFLAGS_NONBLOCK : 0, (int32_t)(intptr_t)&conn,
                                         (int32_t)(intptr_t)&peer);
  if (error) return fail(error);
  if ((flags & SOCK_CLOEXEC) && (error = __wasix_fd_fdflags_set(conn, WASIX_FDFLAGSEXT_CLOEXEC))) {
    (void)__wasi_fd_close(conn);
    return fail(error);
  }
  from_wasix(&peer, addr, len);
  return conn;
}

int accept(int fd, struct sockaddr *__restrict addr, socklen_t *__restrict len) { return accept4(fd, addr, len, 0); }

int shutdown(int fd, int how) {
  if (how != SHUT_RD && how != SHUT_WR && how != SHUT_RDWR) return fail(EINVAL);
  int32_t error = __wasi_sock_shutdown(fd, how);
  return error ? fail(error) : 0;
}

int getsockname(int fd, struct sockaddr *__restrict addr, socklen_t *__restrict len) {
  wasix_addr_port_t w;
  memset(&w, 0, sizeof w);
  int32_t error = __wasix_sock_addr_local(fd, (int32_t)(intptr_t)&w);
  if (error) return fail(error);
  from_wasix(&w, addr, len);
  return 0;
}

int getpeername(int fd, struct sockaddr *__restrict addr, socklen_t *__restrict len) {
  wasix_addr_port_t w;
  memset(&w, 0, sizeof w);
  int32_t error = __wasix_sock_addr_peer(fd, (int32_t)(intptr_t)&w);
  if (error) return fail(error);
  from_wasix(&w, addr, len);
  return 0;
}

/* A send to a peer that is gone is EPIPE and, without MSG_NOSIGNAL, SIGPIPE, as Linux's: the runner's sock_send and
 * sock_send_to answer EPIPE alone (wasix's siflags have no MSG_NOSIGNAL). */
static ssize_t sent(int32_t error, __wasi_size_t n, int flags) {
  if (!error) return n;
  if (error == EPIPE && !(flags & MSG_NOSIGNAL)) (void)__wasix_proc_raise(SIGPIPE);
  return fail(error);
}

ssize_t send(int fd, const void *buf, size_t len, int flags) {
  __wasi_ciovec_t iov = {.buf = buf, .buf_len = len};
  __wasi_size_t n = 0;
  int32_t error = __wasi_sock_send(fd, &iov, 1, flags & MSG_DONTWAIT ? WASIX_SIFLAGS_SEND_DONT_WAIT : 0, &n);
  return sent(error, n, flags);
}

ssize_t sendto(int fd, const void *buf, size_t len, int flags, const struct sockaddr *addr, socklen_t alen) {
  if (!addr) return send(fd, buf, len, flags);
  wasix_addr_port_t w;
  int32_t error = to_wasix(addr, alen, &w);
  if (error) return fail(error);
  __wasi_ciovec_t iov = {.buf = buf, .buf_len = len};
  int32_t n = 0;
  error = __wasix_sock_send_to(fd, (int32_t)(intptr_t)&iov, 1, flags & MSG_DONTWAIT ? WASIX_SIFLAGS_SEND_DONT_WAIT : 0,
                               (int32_t)(intptr_t)&w, (int32_t)(intptr_t)&n);
  return sent(error, n, flags);
}

/* recv's flags as riflags: MSG_PEEK and MSG_WAITALL are preview 1's already (wasi-libc's values), MSG_DONTWAIT wasix's */
static int riflags(int flags) {
  return (flags & (MSG_PEEK | MSG_WAITALL)) | (flags & MSG_DONTWAIT ? WASIX_RIFLAGS_RECV_DONT_WAIT : 0);
}

ssize_t recv(int fd, void *buf, size_t len, int flags) {
  __wasi_iovec_t iov = {.buf = buf, .buf_len = len};
  __wasi_size_t n = 0;
  __wasi_roflags_t ro = 0;
  int32_t error = __wasi_sock_recv(fd, &iov, 1, riflags(flags), &n, &ro);
  return error ? fail(error) : (ssize_t)n;
}

ssize_t recvfrom(int fd, void *__restrict buf, size_t len, int flags, struct sockaddr *__restrict addr,
                 socklen_t *__restrict alen) {
  if (!addr) return recv(fd, buf, len, flags);
  __wasi_iovec_t iov = {.buf = buf, .buf_len = len};
  int32_t n = 0;
  uint16_t ro = 0;
  wasix_addr_port_t w;
  memset(&w, 0, sizeof w);
  int32_t error = __wasix_sock_recv_from(fd, (int32_t)(intptr_t)&iov, 1, riflags(flags), (int32_t)(intptr_t)&n,
                                         (int32_t)(intptr_t)&ro, (int32_t)(intptr_t)&w);
  if (error) return fail(error);
  from_wasix(&w, addr, alen);
  return n;
}

/* The options there are (a level and a name) and how wasix_32v1 has each: a flag, a size, or a time. */
enum kind { FLAG, SIZE, TIME, LINGER };
static int option(int level, int name, int *opt, enum kind *kind) {
  switch (level) {
    case SOL_SOCKET:
      switch (name) {
        case SO_REUSEADDR: *opt = WASIX_SOCK_OPTION_REUSE_ADDR; *kind = FLAG; return 0;
        case SO_REUSEPORT: *opt = WASIX_SOCK_OPTION_REUSE_PORT; *kind = FLAG; return 0;
        case SO_KEEPALIVE: *opt = WASIX_SOCK_OPTION_KEEP_ALIVE; *kind = FLAG; return 0;
        case SO_BROADCAST: *opt = WASIX_SOCK_OPTION_BROADCAST; *kind = FLAG; return 0;
        case SO_ACCEPTCONN: *opt = WASIX_SOCK_OPTION_LISTENING; *kind = FLAG; return 0;
        case SO_ERROR: *opt = WASIX_SOCK_OPTION_LAST_ERROR; *kind = SIZE; return 0;
        case SO_RCVBUF: *opt = WASIX_SOCK_OPTION_RECV_BUF_SIZE; *kind = SIZE; return 0;
        case SO_SNDBUF: *opt = WASIX_SOCK_OPTION_SEND_BUF_SIZE; *kind = SIZE; return 0;
        case SO_PROTOCOL: *opt = WASIX_SOCK_OPTION_PROTO; *kind = SIZE; return 0;
        case SO_RCVTIMEO: *opt = WASIX_SOCK_OPTION_RECV_TIMEOUT; *kind = TIME; return 0;
        case SO_SNDTIMEO: *opt = WASIX_SOCK_OPTION_SEND_TIMEOUT; *kind = TIME; return 0;
        case SO_LINGER: *opt = WASIX_SOCK_OPTION_LINGER; *kind = LINGER; return 0;
      }
      break;
    case IPPROTO_TCP:
      if (name == TCP_NODELAY) { *opt = WASIX_SOCK_OPTION_NO_DELAY; *kind = FLAG; return 0; }
      break;
    case IPPROTO_IPV6:
      if (name == IPV6_V6ONLY) { *opt = WASIX_SOCK_OPTION_ONLY_V6; *kind = FLAG; return 0; }
      break;
    case IPPROTO_IP:
      if (name == IP_TTL) { *opt = WASIX_SOCK_OPTION_TTL; *kind = SIZE; return 0; }
      break;
  }
  return ENOPROTOOPT;
}

int setsockopt(int fd, int level, int name, const void *value, socklen_t len) {
  int opt;
  enum kind kind;
  int32_t error = option(level, name, &opt, &kind);
  if (error) return fail(error);
  if (level == SOL_SOCKET && (name == SO_ACCEPTCONN || name == SO_ERROR || name == SO_PROTOCOL)) return fail(ENOPROTOOPT);
  if (!value) return fail(EFAULT);
  switch (kind) {
    case FLAG:
    case SIZE: {
      if (len < sizeof(int)) return fail(EINVAL);
      int v;
      memcpy(&v, value, sizeof v);
      error = kind == FLAG ? __wasix_sock_set_opt_flag(fd, opt, v != 0) : __wasix_sock_set_opt_size(fd, opt, v < 0 ? 0 : v);
      break;
    }
    case TIME: {
      struct timeval tv;
      if (len < sizeof tv) return fail(EINVAL);
      memcpy(&tv, value, sizeof tv);
      if (tv.tv_usec < 0 || tv.tv_usec >= 1000000) return fail(EDOM);
      wasix_option_timestamp_t t = {.tag = tv.tv_sec > 0 || tv.tv_usec > 0 ? WASIX_OPTION_SOME : WASIX_OPTION_NONE};
      if (tv.tv_sec >= 0) t.ns = (uint64_t)tv.tv_sec * 1000000000 + (uint64_t)tv.tv_usec * 1000;
      error = __wasix_sock_set_opt_time(fd, opt, (int32_t)(intptr_t)&t);
      break;
    }
    case LINGER: {
      struct linger l;
      if (len < sizeof l) return fail(EINVAL);
      memcpy(&l, value, sizeof l);
      wasix_option_timestamp_t t = {.tag = l.l_onoff ? WASIX_OPTION_SOME : WASIX_OPTION_NONE,
                                    .ns = (uint64_t)(l.l_linger < 0 ? 0 : l.l_linger) * 1000000000};
      error = __wasix_sock_set_opt_time(fd, opt, (int32_t)(intptr_t)&t);
      break;
    }
  }
  return error ? fail(error) : 0;
}

/* An option's value, of at most *len bytes, and *len its size, as Linux's. */
static int put(void *value, socklen_t *len, const void *v, socklen_t n) {
  if (!value || !len) return fail(EFAULT);
  memcpy(value, v, *len < n ? *len : n);
  *len = *len < n ? *len : n;
  return 0;
}

int getsockopt(int fd, int level, int name, void *__restrict value, socklen_t *__restrict len) {
  int32_t error;
  if (level == SOL_SOCKET && (name == SO_TYPE || name == SO_DOMAIN)) {
    /* the file type (a pipe is a stream socket to fd_fdstat_get: sock_status tells it from one), the family */
    uint8_t status;
    if ((error = __wasix_sock_status(fd, (int32_t)(intptr_t)&status))) return fail(error);
    int v;
    if (name == SO_TYPE) {
      __wasi_fdstat_t st;
      if ((error = __wasi_fd_fdstat_get(fd, &st))) return fail(error);
      v = st.fs_filetype == __WASI_FILETYPE_SOCKET_DGRAM ? SOCK_DGRAM : SOCK_STREAM;
    } else {
      wasix_addr_port_t w;
      memset(&w, 0, sizeof w);
      if ((error = __wasix_sock_addr_local(fd, (int32_t)(intptr_t)&w))) return fail(error);
      v = w.tag == WASIX_AF_INET6 ? AF_INET6 : w.tag == WASIX_AF_UNIX ? AF_UNIX : AF_INET;
    }
    return put(value, len, &v, sizeof v);
  }
  int opt;
  enum kind kind;
  if ((error = option(level, name, &opt, &kind))) return fail(error);
  switch (kind) {
    case FLAG: {
      uint8_t on = 0;
      if ((error = __wasix_sock_get_opt_flag(fd, opt, (int32_t)(intptr_t)&on))) return fail(error);
      int v = on != 0;
      return put(value, len, &v, sizeof v);
    }
    case SIZE: {
      uint64_t n = 0;
      if ((error = __wasix_sock_get_opt_size(fd, opt, (int32_t)(intptr_t)&n))) return fail(error);
      int v = n > 0x7fffffff ? 0x7fffffff : (int)n;
      return put(value, len, &v, sizeof v);
    }
    case TIME: {
      wasix_option_timestamp_t t = {0};
      if ((error = __wasix_sock_get_opt_time(fd, opt, (int32_t)(intptr_t)&t))) return fail(error);
      struct timeval tv = {0};
      if (t.tag == WASIX_OPTION_SOME) {
        tv.tv_sec = t.ns / 1000000000;
        tv.tv_usec = t.ns % 1000000000 / 1000;
      }
      return put(value, len, &tv, sizeof tv);
    }
    case LINGER: {
      wasix_option_timestamp_t t = {0};
      if ((error = __wasix_sock_get_opt_time(fd, opt, (int32_t)(intptr_t)&t))) return fail(error);
      struct linger l = {.l_onoff = t.tag == WASIX_OPTION_SOME, .l_linger = t.tag == WASIX_OPTION_SOME ? (int)(t.ns / 1000000000) : 0};
      return put(value, len, &l, sizeof l);
    }
  }
  return fail(ENOPROTOOPT);
}

/* poll's revents of a socket (webpod-wasix-poll.c, weak there: a program without sockets does not link this) for an
 * event with an error or a hangup, as Linux's: a failed connect or a reset is POLLOUT | POLLERR | POLLHUP for a writer,
 * POLLIN | POLLERR | POLLHUP for a reader; the peer's end of its writing (EOF) is POLLIN. 0: not a socket (a pipe). */
int __webpod_sock_revents(int fd, int write, int error, int hangup, short *revents) {
  uint8_t status;
  if (__wasix_sock_status(fd, (int32_t)(intptr_t)&status)) return 0;
  if (error) *revents |= (write ? POLLWRNORM : POLLRDNORM) | POLLERR | POLLHUP;
  else if (write) *revents |= POLLWRNORM | (hangup ? POLLHUP : 0);
  else *revents |= POLLRDNORM;
  return 1;
}
