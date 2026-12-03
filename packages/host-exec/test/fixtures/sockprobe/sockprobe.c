// sockprobe: wasix-lite's sockets (packages/host-exec/src/wasix-sock.js, wasix-net.js), called directly (the C
// group's libwebpod-wasix has the POSIX layer; this program has its own few lines of it), one subcommand per behaviour.
// The same file builds natively (cc sockprobe.c) on Linux's sockets: what the native build prints is what the harness
// expects of the wasm one, but where host mode differs on purpose (the cases say which). Built with wasi-sdk 34 by
// build.sh (the module in sockprobe.js, base64).
#define _GNU_SOURCE
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#ifdef __wasi__
#include <wasi/api.h>
#define WX(name) __attribute__((import_module("wasix_32v1"), import_name(#name)))
WX(sock_open) int32_t wx_sock_open(int32_t af, int32_t type, int32_t proto, int32_t *fd);
WX(sock_bind) int32_t wx_sock_bind(int32_t fd, const uint8_t *addr);
WX(sock_listen) int32_t wx_sock_listen(int32_t fd, int32_t backlog);
WX(sock_accept_v2) int32_t wx_sock_accept_v2(int32_t fd, int32_t flags, int32_t *nfd, uint8_t *addr);
WX(sock_connect) int32_t wx_sock_connect(int32_t fd, const uint8_t *addr);
WX(sock_recv_from) int32_t wx_sock_recv_from(int32_t fd, const __wasi_iovec_t *iov, int32_t n, int32_t flags, uint32_t *len, uint16_t *roflags, uint8_t *addr);
WX(sock_send_to) int32_t wx_sock_send_to(int32_t fd, const __wasi_ciovec_t *iov, int32_t n, int32_t flags, const uint8_t *addr, uint32_t *len);
WX(sock_status) int32_t wx_sock_status(int32_t fd, uint8_t *st);
WX(sock_addr_local) int32_t wx_sock_addr_local(int32_t fd, uint8_t *addr);
WX(sock_addr_peer) int32_t wx_sock_addr_peer(int32_t fd, uint8_t *addr);
WX(sock_set_opt_flag) int32_t wx_sock_set_opt_flag(int32_t fd, int32_t opt, int32_t flag);
WX(sock_get_opt_flag) int32_t wx_sock_get_opt_flag(int32_t fd, int32_t opt, uint8_t *flag);
WX(sock_set_opt_size) int32_t wx_sock_set_opt_size(int32_t fd, int32_t opt, int64_t size);
WX(sock_get_opt_size) int32_t wx_sock_get_opt_size(int32_t fd, int32_t opt, uint64_t *size);
WX(sock_set_opt_time) int32_t wx_sock_set_opt_time(int32_t fd, int32_t opt, const uint8_t *t);
WX(resolve) int32_t wx_resolve(const char *host, uint32_t hostlen, int32_t port, uint8_t *addrs, uint32_t n, uint32_t *count);
WX(fd_pipe) int32_t wx_fd_pipe(int32_t *r, int32_t *w);
WX(callback_signal) void wx_callback_signal(const char *name, uint32_t n);
static int sigpipes;
static int alarms;
__attribute__((export_name("on_signal"))) int on_signal(int sig) { if (sig == 13) sigpipes++; if (sig == 14) alarms++; return 0; }
#define P_IN 1
#define P_OUT 2
#define P_ERR 4
#define P_HUP 8
enum { O_NODELAY = 3, O_REUSEADDR = 2, O_KEEPALIVE = 12, O_RCVBUF = 15, O_TYPE = 25, O_ERROR = 11, O_RCVTIMEO = 19, O_LISTENING = 10 };
#define MSG_PEEK_ 1
#define MSG_WAITALL_ 2
#define MSG_DONTWAIT_ 8
// __wasi_addr_port_t: tag, the port (the host's order) at 2, the address at 4; a unix path at 2
static void mkaddr(uint8_t *a, int fam, const char *addr, int port) {
  memset(a, 0, 110);
  if (fam == 'u') { a[0] = 3; strncpy((char *)a + 2, addr, 107); return; }
  a[0] = fam == 6 ? 2 : 1;
  a[2] = port & 255; a[3] = port >> 8;
  if (fam == 6) { if (!strcmp(addr, "::1")) a[19] = 1; return; }
  unsigned b[4] = {0};
  sscanf(addr, "%u.%u.%u.%u", &b[0], &b[1], &b[2], &b[3]);
  for (int i = 0; i < 4; i++) a[4 + i] = b[i];
}
static void showaddr(const uint8_t *a, char *out, int *port) {
  *port = a[2] | a[3] << 8;
  if (a[0] == 1) sprintf(out, "%u.%u.%u.%u", a[4], a[5], a[6], a[7]);
  else if (a[0] == 2) { int z = 1; for (int i = 4; i < 19; i++) z &= !a[i]; sprintf(out, z && a[19] == 1 ? "::1" : z && !a[19] ? "::" : "v6"); }
  else if (a[0] == 3) { strcpy(out, (const char *)a + 2); *port = 0; }
  else { strcpy(out, "?"); *port = 0; }
}
static int s_socket(int fam, int dgram, int nonblock) {
  int32_t fd;
  int e = wx_sock_open(fam == 'u' ? 3 : fam == 6 ? 2 : 1, dgram ? 2 : 1, 0, &fd);
  if (e) return -e;
  if (nonblock) { __wasi_fdstat_t st; __wasi_fd_fdstat_get(fd, &st); __wasi_fd_fdstat_set_flags(fd, st.fs_flags | __WASI_FDFLAGS_NONBLOCK); }
  return fd;
}
static int s_bind(int fd, int fam, const char *addr, int port) { uint8_t a[110]; mkaddr(a, fam, addr, port); return -wx_sock_bind(fd, a); }
static int s_listen(int fd) { return -wx_sock_listen(fd, 16); }
static int s_connect(int fd, int fam, const char *addr, int port) { uint8_t a[110]; mkaddr(a, fam, addr, port); return -wx_sock_connect(fd, a); }
static int s_accept(int fd, int nonblock, char *peer, int *port) {
  int32_t n; uint8_t a[110];
  int e = wx_sock_accept_v2(fd, nonblock ? __WASI_FDFLAGS_NONBLOCK : 0, &n, a);
  if (e) return -e;
  if (peer) showaddr(a, peer, port);
  return n;
}
static int s_send(int fd, const void *b, int n, int flags) {
  __wasi_ciovec_t v = { b, n }; __wasi_size_t k;
  int e = __wasi_sock_send(fd, &v, 1, flags ? 1 /* wasix's SEND_DONT_WAIT */ : 0, &k);
  return e ? -e : (int)k;
}
static int s_recv(int fd, void *b, int n, int flags) {
  __wasi_iovec_t v = { b, n }; __wasi_size_t k; __wasi_roflags_t ro;
  int e = __wasi_sock_recv(fd, &v, 1, flags, &k, &ro);
  return e ? -e : (int)k;
}
static int s_sendto(int fd, const void *b, int n, int fam, const char *addr, int port) {
  __wasi_ciovec_t v = { b, n }; uint32_t k; uint8_t a[110];
  mkaddr(a, fam, addr, port);
  int e = wx_sock_send_to(fd, &v, 1, 0, a, &k);
  return e ? -e : (int)k;
}
static int s_recvfrom(int fd, void *b, int n, int flags, char *from, int *port, int *trunc) {
  __wasi_iovec_t v = { b, n }; uint32_t k; uint16_t ro; uint8_t a[110];
  int e = wx_sock_recv_from(fd, &v, 1, flags, &k, &ro, a);
  if (e) return -e;
  if (from) showaddr(a, from, port);
  if (trunc) *trunc = ro & 1;
  return (int)k;
}
static int s_shutdown(int fd, int how) { return -__wasi_sock_shutdown(fd, how); }
static int s_name(int fd, int peer, char *addr, int *port) {
  uint8_t a[110];
  int e = peer ? wx_sock_addr_peer(fd, a) : wx_sock_addr_local(fd, a);
  if (e) return -e;
  showaddr(a, addr, port);
  return 0;
}
static int s_error(int fd) { uint64_t v = 0; int e = wx_sock_get_opt_size(fd, O_ERROR, &v); return e ? -e : (int)v; }
static int s_setflag(int fd, int opt, int on) { return -wx_sock_set_opt_flag(fd, opt, on); }
static int s_getflag(int fd, int opt) { uint8_t v = 0; int e = wx_sock_get_opt_flag(fd, opt, &v); return e ? -e : v; }
static int s_type(int fd) { uint64_t v = 0; int e = wx_sock_get_opt_size(fd, O_TYPE, &v); return e ? -e : v == 1 ? 1 : v == 2 ? 2 : 0; }
static int s_rcvtimeo(int fd, int ms) { uint8_t t[16] = {1}; uint64_t ns = (uint64_t)ms * 1000000; memcpy(t + 8, &ns, 8); return -wx_sock_set_opt_time(fd, O_RCVTIMEO, t); }
// poll_oneoff on one fd for read and/or write: what of P_IN, P_OUT, P_ERR, P_HUP (libwebpod-wasix's mapping)
static int s_poll(int fd, int events, int ms) {
  __wasi_subscription_t s[3]; __wasi_event_t ev[3]; __wasi_size_t n; int k = 0;
  memset(s, 0, sizeof s);
  if (events & P_IN) { s[k].userdata = P_IN; s[k].u.tag = __WASI_EVENTTYPE_FD_READ; s[k].u.u.fd_read.file_descriptor = fd; k++; }
  if (events & P_OUT) { s[k].userdata = P_OUT; s[k].u.tag = __WASI_EVENTTYPE_FD_WRITE; s[k].u.u.fd_write.file_descriptor = fd; k++; }
  if (ms >= 0) { s[k].userdata = 0; s[k].u.tag = __WASI_EVENTTYPE_CLOCK; s[k].u.u.clock.id = __WASI_CLOCKID_MONOTONIC; s[k].u.u.clock.timeout = (uint64_t)ms * 1000000; k++; }
  if (__wasi_poll_oneoff(s, ev, k, &n)) return -1;
  int r = 0;
  for (unsigned i = 0; i < n; i++) {
    if (!ev[i].userdata) continue;
    if (ev[i].error) r |= ev[i].userdata == P_OUT && ev[i].error == __WASI_ERRNO_PIPE ? P_OUT | P_ERR : ev[i].error == __WASI_ERRNO_PIPE ? P_HUP : P_ERR;
    else r |= ev[i].userdata;
    if (ev[i].fd_readwrite.flags & __WASI_EVENTRWFLAGS_FD_READWRITE_HANGUP) r |= P_HUP;
  }
  return r;
}
static int s_resolve(const char *host, char out[][64], int max) {
  uint8_t a[18 * 8]; uint32_t n;
  int e = wx_resolve(host, strlen(host), 0, a, max, &n);
  if (e) return -e;
  for (unsigned i = 0; i < n; i++) { uint8_t *p = a + 18 * i; if (p[0] == 1) sprintf(out[i], "%u.%u.%u.%u", p[2], p[3], p[4], p[5]); else strcpy(out[i], "v6"); }
  return n;
}
static int s_pipe(int *r, int *w) { int32_t a, b; int e = wx_fd_pipe(&a, &b); *r = a; *w = b; return -e; }
static void s_nonblock(int fd, int on) { __wasi_fdstat_t st; __wasi_fd_fdstat_get(fd, &st); __wasi_fd_fdstat_set_flags(fd, on ? st.fs_flags | __WASI_FDFLAGS_NONBLOCK : st.fs_flags & ~__WASI_FDFLAGS_NONBLOCK); }
static void s_init(void) { wx_callback_signal("on_signal", 9); }
WX(proc_raise_interval) int32_t wx_proc_raise_interval(int32_t sig, int64_t ns, int32_t repeat);
static void s_alarm(int ms) { wx_proc_raise_interval(14, (int64_t)ms * 1000000, 0); }
static int s_write(int fd, const void *b, int n) { __wasi_ciovec_t v = { b, n }; __wasi_size_t k; int e = __wasi_fd_write(fd, &v, 1, &k); return e ? -e : (int)k; }
#define s_close close
#else
#include <arpa/inet.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <signal.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/un.h>
static int sigpipes;
static void on_sigpipe(int s) { (void)s; sigpipes++; }
#define P_IN POLLIN
#define P_OUT POLLOUT
#define P_ERR POLLERR
#define P_HUP POLLHUP
enum { O_NODELAY = -1, O_REUSEADDR = SO_REUSEADDR, O_KEEPALIVE = SO_KEEPALIVE, O_LISTENING = SO_ACCEPTCONN };
#define MSG_PEEK_ MSG_PEEK
#define MSG_WAITALL_ MSG_WAITALL
#define MSG_DONTWAIT_ MSG_DONTWAIT
typedef union { struct sockaddr sa; struct sockaddr_in in; struct sockaddr_in6 in6; struct sockaddr_un un; } addr_t;
static socklen_t mkaddr(addr_t *a, int fam, const char *addr, int port) {
  memset(a, 0, sizeof *a);
  if (fam == 'u') { a->un.sun_family = AF_UNIX; strncpy(a->un.sun_path, addr, sizeof a->un.sun_path - 1); return sizeof a->un; }
  if (fam == 6) { a->in6.sin6_family = AF_INET6; a->in6.sin6_port = htons(port); inet_pton(AF_INET6, addr, &a->in6.sin6_addr); return sizeof a->in6; }
  a->in.sin_family = AF_INET; a->in.sin_port = htons(port); inet_pton(AF_INET, addr, &a->in.sin_addr); return sizeof a->in;
}
static void showaddr(const addr_t *a, char *out, int *port) {
  if (a->sa.sa_family == AF_INET) { inet_ntop(AF_INET, &a->in.sin_addr, out, 64); *port = ntohs(a->in.sin_port); }
  else if (a->sa.sa_family == AF_INET6) { inet_ntop(AF_INET6, &a->in6.sin6_addr, out, 64); *port = ntohs(a->in6.sin6_port); }
  else if (a->sa.sa_family == AF_UNIX) { strcpy(out, a->un.sun_path); *port = 0; }
  else { strcpy(out, "?"); *port = 0; }
}
static int R(int x) { return x < 0 ? -errno : x; }
static int s_socket(int fam, int dgram, int nonblock) { return R(socket(fam == 'u' ? AF_UNIX : fam == 6 ? AF_INET6 : AF_INET, (dgram ? SOCK_DGRAM : SOCK_STREAM) | (nonblock ? SOCK_NONBLOCK : 0), 0)); }
static int s_bind(int fd, int fam, const char *addr, int port) { addr_t a; socklen_t n = mkaddr(&a, fam, addr, port); return R(bind(fd, &a.sa, n)); }
static int s_listen(int fd) { return R(listen(fd, 16)); }
static int s_connect(int fd, int fam, const char *addr, int port) { addr_t a; socklen_t n = mkaddr(&a, fam, addr, port); return R(connect(fd, &a.sa, n)); }
static int s_accept(int fd, int nonblock, char *peer, int *port) { addr_t a; socklen_t n = sizeof a; int r = accept4(fd, &a.sa, &n, nonblock ? SOCK_NONBLOCK : 0); if (r < 0) return -errno; if (peer) showaddr(&a, peer, port); return r; }
static int s_send(int fd, const void *b, int n, int flags) { return R((int)send(fd, b, n, MSG_NOSIGNAL | (flags ? MSG_DONTWAIT : 0))); }
static int s_recv(int fd, void *b, int n, int flags) { return R((int)recv(fd, b, n, flags)); }
static int s_sendto(int fd, const void *b, int n, int fam, const char *addr, int port) { addr_t a; socklen_t l = mkaddr(&a, fam, addr, port); return R((int)sendto(fd, b, n, 0, &a.sa, l)); }
static int s_recvfrom(int fd, void *b, int n, int flags, char *from, int *port, int *trunc) {
  addr_t a; struct iovec v = { b, n }; struct msghdr m = { &a, sizeof a, &v, 1, 0, 0, 0 };
  int r = recvmsg(fd, &m, flags);
  if (r < 0) return -errno;
  if (from) showaddr(&a, from, port);
  if (trunc) *trunc = !!(m.msg_flags & MSG_TRUNC);
  return r;
}
static int s_shutdown(int fd, int how) { return R(shutdown(fd, how == 1 ? SHUT_RD : how == 2 ? SHUT_WR : SHUT_RDWR)); }
static int s_name(int fd, int peer, char *addr, int *port) { addr_t a; socklen_t n = sizeof a; int r = peer ? getpeername(fd, &a.sa, &n) : getsockname(fd, &a.sa, &n); if (r < 0) return -errno; showaddr(&a, addr, port); return 0; }
static int s_error(int fd) { int v = 0; socklen_t n = sizeof v; return getsockopt(fd, SOL_SOCKET, SO_ERROR, &v, &n) < 0 ? -errno : v; }
static int s_setflag(int fd, int opt, int on) { return opt == O_NODELAY ? R(setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &on, sizeof on)) : R(setsockopt(fd, SOL_SOCKET, opt, &on, sizeof on)); }
static int s_getflag(int fd, int opt) { int v = 0; socklen_t n = sizeof v; int r = opt == O_NODELAY ? getsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &v, &n) : getsockopt(fd, SOL_SOCKET, opt, &v, &n); return r < 0 ? -errno : !!v; }
static int s_type(int fd) { int v = 0; socklen_t n = sizeof v; if (getsockopt(fd, SOL_SOCKET, SO_TYPE, &v, &n) < 0) return -errno; return v == SOCK_STREAM ? 1 : v == SOCK_DGRAM ? 2 : 0; }
static int s_rcvtimeo(int fd, int ms) { struct timeval t = { ms / 1000, (ms % 1000) * 1000 }; return R(setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &t, sizeof t)); }
static int s_poll(int fd, int events, int ms) { struct pollfd p = { fd, (short)events, 0 }; int r = poll(&p, 1, ms); return r < 0 ? -1 : p.revents; }
static int s_resolve(const char *host, char out[][64], int max) {
  struct addrinfo h = { .ai_family = AF_INET, .ai_socktype = SOCK_STREAM }, *res, *p;
  if (getaddrinfo(host, NULL, &h, &res)) return -ENOENT;
  int n = 0;
  for (p = res; p && n < max; p = p->ai_next) inet_ntop(AF_INET, &((struct sockaddr_in *)p->ai_addr)->sin_addr, out[n++], 64);
  freeaddrinfo(res);
  return n;
}
static int s_pipe(int *r, int *w) { int p[2]; if (pipe(p) < 0) return -errno; *r = p[0]; *w = p[1]; return 0; }
static void s_nonblock(int fd, int on) { int f = fcntl(fd, F_GETFL); fcntl(fd, F_SETFL, on ? f | O_NONBLOCK : f & ~O_NONBLOCK); }
static int alarms;
static void on_alarm(int s) { (void)s; alarms++; }
static void s_init(void) { signal(SIGPIPE, on_sigpipe); struct sigaction a = { 0 }; a.sa_handler = on_alarm; sigaction(SIGALRM, &a, NULL); }
static void s_alarm(int ms) { struct itimerval t = { { 0, 0 }, { ms / 1000, (ms % 1000) * 1000 } }; setitimer(ITIMER_REAL, &t, NULL); }
static int s_write(int fd, const void *b, int n) { return R((int)write(fd, b, n)); }
#define s_close close
#endif

static const char *en(int e) {
  if (e >= 0) return "0";
  switch (-e) {
  case EAGAIN: return "EAGAIN"; case ECONNREFUSED: return "ECONNREFUSED"; case ECONNRESET: return "ECONNRESET";
  case EINPROGRESS: return "EINPROGRESS"; case EALREADY: return "EALREADY"; case EISCONN: return "EISCONN"; case ENOTCONN: return "ENOTCONN";
  case EINVAL: return "EINVAL"; case ENOTSOCK: return "ENOTSOCK"; case EOPNOTSUPP: return "EOPNOTSUPP"; case EADDRINUSE: return "EADDRINUSE";
  case ENOENT: return "ENOENT"; case EPIPE: return "EPIPE"; case EBADF: return "EBADF"; case ENETUNREACH: return "ENETUNREACH";
  case EDESTADDRREQ: return "EDESTADDRREQ"; case EAFNOSUPPORT: return "EAFNOSUPPORT"; case EINTR: return "EINTR";
  default: { static char b[16]; sprintf(b, "E%d", -e); return b; }
  }
}
static double now_ms(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1e3 + t.tv_nsec / 1e6; }
#define say(...) (printf(__VA_ARGS__), fflush(stdout))
// All of fd's bytes up to EOF (or max).
static int slurp(int fd, char *b, int max) { int got = 0, n; while (got < max && (n = s_recv(fd, b + got, max - got, 0)) > 0) got += n; b[got] = 0; return n < 0 && !got ? n : got; }

// client <host> <port> <path> [nb]: an HTTP/1.1 GET over a stream socket: the status line and body
static int run_client(int argc, char **argv) {
  const char *host = argv[2], *path = argv[4];
  int port = atoi(argv[3]), nb = argc > 5;
  char addrs[8][64];
  int n = s_resolve(host, addrs, 8);
  if (n <= 0) { say("resolve %s\n", en(n)); return 1; }
  if (getenv("SOCKPROBE_DEBUG")) say("resolved %s\n", addrs[0]);
  int fd = s_socket(4, 0, nb);
  int r = s_connect(fd, 4, addrs[0], port);
  say("connect %s\n", en(r));
  if (nb) {
    int ev = s_poll(fd, P_OUT, 5000);
    say("poll writable %d, error %d\n", !!(ev & P_OUT), !!(ev & P_ERR));
    say("SO_ERROR %s\n", en(-s_error(fd)));
  }
  char a[64]; int p = -1;
  s_name(fd, 1, a, &p);
  say("peer port %d\n", p == port);
  char req[512];
  int len = snprintf(req, sizeof req, "GET %s HTTP/1.1\r\nhost: %s:%d\r\nconnection: close\r\n\r\n", path, host, port);
  int sent = 0;
  while (sent < len) { int k = s_send(fd, req + sent, len - sent, 0); if (k == -EAGAIN) { s_poll(fd, P_OUT, 5000); continue; } if (k <= 0) { say("send %s\n", en(k)); return 1; } sent += k; }
  say("sent %d\n", sent == len);
  static char buf[1 << 16];
  int got = 0;
  for (;;) {
    int k = s_recv(fd, buf + got, sizeof buf - 1 - got, 0);
    if (k == -EAGAIN) { s_poll(fd, P_IN, 5000); continue; }
    if (k <= 0) { if (k < 0) say("recv %s\n", en(k)); break; }
    got += k;
  }
  buf[got] = 0;
  char *eol = strstr(buf, "\r\n"), *body = strstr(buf, "\r\n\r\n");
  say("status %.*s\n", eol ? (int)(eol - buf) : 0, buf);
  if (body) *body = 0, body += 4;
  // (a chunked body as its bytes)
  for (char *h = buf; *h; h++) *h = *h >= 'A' && *h <= 'Z' ? *h + 32 : *h;
  if (body && strstr(buf, "transfer-encoding: chunked")) {
    char *o = body, *i = body;
    for (long n; (n = strtol(i, &i, 16)) > 0; i += 2) { i = strstr(i, "\r\n") + 2; memmove(o, i, n); o += n; i += n; }
    *o = 0;
  }
  say("body %s\n", body ? body : "");
  s_close(fd);
  return 0;
}

// refused <port> [nb]: a connect nobody takes
static int run_refused(int argc, char **argv) {
  int port = atoi(argv[2]), nb = argc > 3;
  int fd = s_socket(4, 0, nb);
  int r = s_connect(fd, 4, "127.0.0.1", port);
  say("connect %s\n", en(r));
  if (nb) {
    int ev = s_poll(fd, P_OUT, 5000);
    say("poll ready %d, error %d\n", ev > 0, !!(ev & P_ERR));
    say("SO_ERROR %s\n", en(-s_error(fd)));
    say("SO_ERROR again %s\n", en(-s_error(fd)));
  }
  s_close(fd);
  return 0;
}

// serve <port> <n>: an HTTP server of n requests (port 0: any): what it served
static int run_serve(int argc, char **argv) {
  int port = atoi(argv[2]), n = atoi(argv[3]);
  int l = s_socket(4, 0, 0);
  s_setflag(l, O_REUSEADDR, 1);
  int r = s_bind(l, 4, "0.0.0.0", port);
  if (r < 0) { say("bind %s\n", en(r)); return 1; }
  r = s_listen(l);
  if (r < 0) { say("listen %s\n", en(r)); return 1; }
  char a[64]; int p;
  s_name(l, 0, a, &p);
  if (port) say("listening %d\n", p); else say("listening any %d\n", p > 0);
  say("SO_ACCEPTCONN %d\n", s_getflag(l, O_LISTENING));
  for (int i = 0; i < n; i++) {
    char peer[64]; int pp;
    int c = s_accept(l, 0, peer, &pp);
    if (c < 0) { say("accept %s\n", en(c)); return 1; }
    char req[4096] = ""; int got = 0;
    while (got < (int)sizeof req - 1 && !strstr(req, "\r\n\r\n")) { int k = s_recv(c, req + got, sizeof req - 1 - got, 0); if (k <= 0) break; got += k; req[got] = 0; }
    char method[16] = "", target[256] = "";
    sscanf(req, "%15s %255s", method, target);
    char body[512], resp[1024];
    int bl = snprintf(body, sizeof body, "hello from wasm %s %s", method, target);
    int rl = snprintf(resp, sizeof resp, "HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: %d\r\nconnection: close\r\n\r\n%s", bl, body);
    s_send(c, resp, rl, 0);
    s_shutdown(c, 2);
    // (the client's end, then ours)
    char rest[64];
    while (s_recv(c, rest, sizeof rest, 0) > 0) {}
    s_close(c);
    say("served %s %s from %s\n", method, target, strcmp(peer, "127.0.0.1") ? peer : "loopback");
  }
  s_close(l);
  say("closed\n");
  return 0;
}

// self: a listener and a connection to it in one process: non-blocking connect, poll on both, accept, the bytes both
// ways, MSG_PEEK, MSG_WAITALL, half-close (EOF on the other side), the addresses, a recv timeout
static int run_self(void) {
  int l = s_socket(4, 0, 0);
  int r = s_bind(l, 4, "127.0.0.1", 0);
  say("bind %s\n", en(r));
  char a[64]; int lp;
  s_name(l, 0, a, &lp);
  say("bound %s port>0 %d\n", a, lp > 0);
  say("listen %s\n", en(s_listen(l)));
  say("poll listener empty %d\n", s_poll(l, P_IN, 0));
  s_nonblock(l, 1);
  say("accept nonblock empty %s\n", en(s_accept(l, 0, NULL, NULL)));
  s_nonblock(l, 0);
  int c = s_socket(4, 0, 1);
  r = s_connect(c, 4, "127.0.0.1", lp);
  say("connect %s\n", r == -EINPROGRESS || r == 0 ? "in progress or done" : en(r));
  say("poll listener %d\n", !!(s_poll(l, P_IN, 5000) & P_IN));
  char peer[64]; int pp;
  int s = s_accept(l, 0, peer, &pp);
  say("accepted %d from %s\n", s >= 0, peer);
  say("poll client writable %d\n", !!(s_poll(c, P_OUT, 5000) & P_OUT));
  say("SO_ERROR %s\n", en(-s_error(c)));
  // (its port: the net Worker's, which the server's view of its peer is not in host mode)
  int cp; s_name(c, 0, a, &cp);
  say("client local %s port>0 %d\n", a, cp > 0);
  s_name(c, 1, a, &cp);
  say("client peer %s %d\n", a, cp == lp);
  say("recv nonblock empty %s\n", en(s_recv(c, a, 4, 0)));
  say("send %d\n", s_send(c, "hello server", 12, 0));
  char b[64] = {0};
  say("poll server readable %d\n", !!(s_poll(s, P_IN, 5000) & P_IN));
  int k = s_recv(s, b, 5, MSG_PEEK_);
  say("peek %d %.*s\n", k, k, b);
  k = s_recv(s, b, 12, MSG_WAITALL_);
  say("recv %d %.*s\n", k, k, b);
  say("send back %d\n", s_send(s, "hi client", 9, 0));
  while (!(s_poll(c, P_IN, 5000) & P_IN)) {}
  k = s_recv(c, b, sizeof b, 0);
  say("client got %d %.*s\n", k, k, b);
  // the client's half-close: EOF for the server, which can still send
  say("shutdown wr %s\n", en(s_shutdown(c, 2)));
  say("send after shutdown %s sigpipes %d\n", en(s_send(c, "x", 1, 0)), sigpipes);
  int wr = s_write(c, "x", 1);
  say("write after shutdown %s sigpipes %d\n", en(wr), sigpipes);
  int ev = s_poll(s, P_IN, 5000);
  say("server sees EOF: readable %d\n", !!(ev & P_IN));
  say("server recv %d\n", s_recv(s, b, sizeof b, 0));
  say("server sends after it %d\n", s_send(s, "bye", 3, 0));
  s_close(s);
  s_nonblock(c, 0);
  k = slurp(c, b, sizeof b - 1);
  say("client got %d %s then EOF\n", k, b);
  s_close(c);
  // a recv timeout (SO_RCVTIMEO) on a connection that sends nothing
  c = s_socket(4, 0, 0);
  s_connect(c, 4, "127.0.0.1", lp);
  s = s_accept(l, 0, NULL, NULL);
  s_rcvtimeo(c, 300);
  double t0 = now_ms();
  r = s_recv(c, b, 4, 0);
  double dt = now_ms() - t0;
  say("recv timeout %s after about 300 ms %d\n", en(r), dt > 250 && dt < 2000);
  // the peer's close: EOF; a close with nothing read: then EPIPE on send (and SIGPIPE only where it says so)
  s_close(s);
  say("recv after the peer's close %d\n", s_recv(c, b, 4, 0));
  s_close(c);
  s_close(l);
  return 0;
}

// udp: two datagram sockets on the loopback: a datagram each way, its sender, a connected one, one cut short, the
// addresses; a datagram socket that is not connected has no peer
static int run_udp(void) {
  int A = s_socket(4, 1, 0), B = s_socket(4, 1, 0);
  say("bind A %s, B %s\n", en(s_bind(A, 4, "127.0.0.1", 0)), en(s_bind(B, 4, "127.0.0.1", 0)));
  char a[64]; int ap, bp;
  s_name(A, 0, a, &ap); s_name(B, 0, a, &bp);
  say("ports %d %d different %d\n", ap > 0, bp > 0, ap != bp);
  say("peer of A %s\n", en(s_name(A, 1, a, &ap)));
  s_name(A, 0, a, &ap);
  say("B sendto A %d\n", s_sendto(B, "ping", 4, 4, "127.0.0.1", ap));
  char buf[64], from[64]; int fp, tr;
  int k = s_recvfrom(A, buf, sizeof buf, 0, from, &fp, &tr);
  say("A got %d %.*s from %s port is B's %d\n", k, k, buf, from, fp == bp);
  say("A sendto B %d\n", s_sendto(A, "pong", 4, 4, from, fp));
  k = s_recvfrom(B, buf, sizeof buf, 0, from, &fp, &tr);
  say("B got %d %.*s from A %d\n", k, k, buf, fp == ap);
  // cut short: the rest of the datagram is gone
  s_sendto(B, "0123456789", 10, 4, "127.0.0.1", ap);
  k = s_recvfrom(A, buf, 4, 0, NULL, NULL, &tr);
  say("short read %d %.*s truncated %d\n", k, k, buf, tr);
  say("then %s\n", en(s_recv(A, buf, sizeof buf, MSG_DONTWAIT_)));
  // connected: send without an address; recv takes the peer's only
  say("connect B to A %s\n", en(s_connect(B, 4, "127.0.0.1", ap)));
  say("send %d\n", s_send(B, "via connect", 11, 0));
  k = s_recv(A, buf, sizeof buf, 0);
  say("A got %d %.*s\n", k, k, buf);
  say("poll A empty %d, writable %d\n", s_poll(A, P_IN, 0) & P_IN, !!(s_poll(A, P_OUT, 0) & P_OUT));
  s_sendto(B, "peek", 4, 4, "127.0.0.1", ap);
  k = s_recv(A, buf, sizeof buf, MSG_PEEK_);
  say("peek %d %.*s, ", k, k, buf);
  k = s_recv(A, buf, sizeof buf, 0);
  say("then %d %.*s\n", k, k, buf);
  say("listen %s\n", en(s_listen(A)));
  s_close(A); s_close(B);
  return 0;
}

// unix <path>: a unix socket's listener and a connection to it in one process; a path nobody listens on
static int run_unix(int argc, char **argv) {
  const char *path = argv[2];
  unlink(path);
  int l = s_socket('u', 0, 0);
  say("bind %s\n", en(s_bind(l, 'u', path, 0)));
  say("bind again %s\n", en(s_bind(s_socket('u', 0, 0), 'u', path, 0)));
  say("listen %s\n", en(s_listen(l)));
  int c = s_socket('u', 0, 0);
  say("connect %s\n", en(s_connect(c, 'u', path, 0)));
  int s = s_accept(l, 0, NULL, NULL);
  say("accepted %d\n", s >= 0);
  char b[64];
  say("send %d\n", s_send(c, "over unix", 9, 0));
  int k = s_recv(s, b, sizeof b, 0);
  say("got %d %.*s\n", k, k, b);
  say("send back %d\n", s_send(s, "and back", 8, 0));
  k = s_recv(c, b, sizeof b, 0);
  say("got %d %.*s\n", k, k, b);
  s_close(s);
  say("then EOF %d\n", s_recv(c, b, sizeof b, 0));
  s_close(c); s_close(l);
  c = s_socket('u', 0, 0);
  say("connect to nothing %s\n", en(s_connect(c, 'u', "/tmp/sockprobe-nothing.sock", 0)));
  unlink(path);
  return 0;
}

// errors: what is not a socket, or not that kind of socket
static int run_errors(void) {
  int r = -1, w = -1;
  s_pipe(&r, &w);
  char b[4];
  say("recv on a pipe %s\n", en(s_recv(r, b, 1, 0)));
  say("send on a pipe %s\n", en(s_send(w, "x", 1, 0)));
  say("listen on a pipe %s\n", en(s_listen(r)));
  int t = s_socket(4, 0, 0);
  say("type %d\n", s_type(t));
  say("accept unlistened %s\n", en(s_accept(t, 0, NULL, NULL)));
  char a[64]; int p;
  say("peer unconnected %s\n", en(s_name(t, 1, a, &p)));
  say("recv unconnected %s\n", en(s_recv(t, b, 1, 0)));
  say("send unconnected %s\n", en(s_send(t, "x", 1, 0)));
  say("shutdown unconnected %s\n", en(s_shutdown(t, 3)));
  s_name(t, 0, a, &p);
  say("local unbound %s %d\n", a, p);
  const char *names[] = { "nodelay", "keepalive", "reuseaddr" };
  int opts[] = { O_NODELAY, O_KEEPALIVE, O_REUSEADDR };
  for (int i = 0; i < 3; i++) {
    int before = s_getflag(t, opts[i]), set = s_setflag(t, opts[i], 1), after = s_getflag(t, opts[i]);
    say("%s %d -> %s -> %d\n", names[i], before, en(set), after);
  }
  s_close(t);
  int u = s_socket(4, 1, 0);
  say("udp type %d\n", s_type(u));
  say("udp send without an address %s\n", en(s_send(u, "x", 1, 0)));
  s_close(u);
  return 0;
}


// The body of an HTTP response in b (len bytes; chunked or not): its length, b's start moved to it.
static long body_of(char *b, long len, char **body) {
  char *h = strstr(b, "\r\n\r\n");
  if (!h) return -1;
  *h = 0;
  for (char *x = b; *x; x++) *x = *x >= 'A' && *x <= 'Z' ? *x + 32 : *x;
  char *i = h + 4, *end = b + len, *o = i;
  *body = i;
  if (!strstr(b, "transfer-encoding: chunked")) return end - i;
  for (long n; i < end && (n = strtol(i, &i, 16)) > 0; ) { i = strstr(i, "\r\n") + 2; memmove(o, i, n); o += n; i += n + 2; }
  return o - *body;
}
static long fetch_all(int fd, char **buf) {
  long cap = 1 << 20, got = 0;
  *buf = malloc(cap);
  for (;;) {
    if (got + 65536 > cap) *buf = realloc(*buf, cap *= 2);
    int k = s_recv(fd, *buf + got, 65536, 0);
    if (k <= 0) break;
    got += k;
  }
  (*buf)[got] = 0;
  return got;
}
static int sum_of(const unsigned char *b, long n) { long s = 0; for (long i = 0; i < n; i++) s = (s + b[i]) % 65521; return (int)s; }
static int dial(const char *host, int port) {
  char addrs[8][64];
  int n = s_resolve(host, addrs, 8);
  if (n <= 0) return n ? n : -ENOENT;
  int fd = s_socket(4, 0, 0);
  int r = s_connect(fd, 4, addrs[0], port);
  return r < 0 ? r : fd;
}
// big <host> <port> <path>: a large download through the rings: its length and sum
static int run_big(int argc, char **argv) {
  (void)argc;
  int fd = dial(argv[2], atoi(argv[3]));
  if (fd < 0) { say("connect %s\n", en(fd)); return 1; }
  char req[512];
  int len = snprintf(req, sizeof req, "GET %s HTTP/1.1\r\nhost: %s:%s\r\nconnection: close\r\n\r\n", argv[4], argv[2], argv[3]);
  s_send(fd, req, len, 0);
  char *buf, *body;
  long got = fetch_all(fd, &buf), n = body_of(buf, got, &body);
  say("got %ld %d\n", n, sum_of((unsigned char *)body, n));
  s_close(fd);
  return 0;
}
// upload <host> <port> <bytes>: a large POST through the rings (sent while nothing is read back), its echo
static int run_upload(int argc, char **argv) {
  (void)argc;
  long size = atol(argv[4]);
  int fd = dial(argv[2], atoi(argv[3]));
  if (fd < 0) { say("connect %s\n", en(fd)); return 1; }
  char req[512];
  int len = snprintf(req, sizeof req, "POST /echo HTTP/1.1\r\nhost: %s:%s\r\ncontent-type: application/octet-stream\r\ncontent-length: %ld\r\nconnection: close\r\n\r\n", argv[2], argv[3], size);
  s_send(fd, req, len, 0);
  unsigned char *data = malloc(size);
  for (long i = 0; i < size; i++) data[i] = (unsigned char)(i * 7 % 251);
  long sent = 0;
  while (sent < size) { int k = s_send(fd, data + sent, size - sent > 100000 ? 100000 : (int)(size - sent), 0); if (k <= 0) { say("send %s\n", en(k)); return 1; } sent += k; }
  say("sent %ld %d\n", sent, sum_of(data, size));
  char *buf, *body;
  long got = fetch_all(fd, &buf), n = body_of(buf, got, &body);
  say("echoed %ld %d same %d\n", n, sum_of((unsigned char *)body, n), n == size && !memcmp(body, data, size));
  s_close(fd);
  return 0;
}
// eintr: a signal its handler takes (no SA_RESTART) in a blocking accept and recv: EINTR
static int run_eintr(void) {
  int l = s_socket(4, 0, 0);
  s_bind(l, 4, "127.0.0.1", 0);
  s_listen(l);
  s_alarm(200);
  int r = s_accept(l, 0, NULL, NULL);
  say("accept %s alarms %d\n", en(r), alarms);
  char a[64]; int lp;
  s_name(l, 0, a, &lp);
  int c = s_socket(4, 0, 0);
  s_connect(c, 4, "127.0.0.1", lp);
  int s = s_accept(l, 0, NULL, NULL);
  s_alarm(200);
  char b[4];
  r = s_recv(c, b, 4, 0);
  say("recv %s alarms %d\n", en(r), alarms);
  s_send(s, "ok", 2, 0);
  r = s_recv(c, b, 4, 0);
  say("then %d\n", r);
  s_close(s); s_close(c); s_close(l);
  return 0;
}

int main(int argc, char **argv) {
  s_init();
  if (argc < 2) { fprintf(stderr, "usage: sockprobe <subcommand> ...\n"); return 2; }
  const char *c = argv[1];
  if (!strcmp(c, "resolve")) {
    char addrs[8][64];
    int n = s_resolve(argv[2], addrs, 8);
    if (n < 0) { say("resolve %s\n", en(n)); return 0; }
    say("resolve %d %s\n", n > 0, !strncmp(addrs[0], "127.", 4) ? "loopback" : !strncmp(addrs[0], "198.18.", 7) ? "fake" : addrs[0]);
    return 0;
  }
  if (!strcmp(c, "client")) return run_client(argc, argv);
  if (!strcmp(c, "refused")) return run_refused(argc, argv);
  if (!strcmp(c, "serve")) return run_serve(argc, argv);
  if (!strcmp(c, "self")) return run_self();
  if (!strcmp(c, "udp")) return run_udp();
  if (!strcmp(c, "unix")) return run_unix(argc, argv);
  if (!strcmp(c, "errors")) return run_errors();
  if (!strcmp(c, "big")) return run_big(argc, argv);
  if (!strcmp(c, "upload")) return run_upload(argc, argv);
  if (!strcmp(c, "eintr")) return run_eintr();
  // cat <file>: a file of the read-only tree (the controller's rootFiles: the pod's CA)
  if (!strcmp(c, "cat")) { FILE *f = fopen(argv[2], "r"); if (!f) { say("cat %s\n", en(-errno)); return 1; } char b[256]; size_t n; while ((n = fread(b, 1, sizeof b, f)) > 0) fwrite(b, 1, n, stdout); fclose(f); return 0; }
  fprintf(stderr, "sockprobe: no subcommand %s\n", c);
  return 2;
}
