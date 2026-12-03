/* wasi-libc's <sys/socket.h> with what its wasip1 target leaves out and libwebpod-wasix has (webpod-wasix-sock.c, on
 * wasix-lite's sockets): socket, bind, listen, connect, getsockname, getpeername, sendto, recvfrom, setsockopt, and the
 * constants of their options and flags. The values are Linux's (as wasi-libc's wasip2 target has them), but for those
 * wasi-libc's wasip1 headers already give: AF_* (WASI's address families), SOCK_STREAM and SOCK_DGRAM (WASI's file
 * types), SOL_SOCKET, SO_TYPE, SHUT_*, MSG_PEEK and MSG_WAITALL (WASI's riflags). */
#ifndef WEBPOD_WASIX_SYS_SOCKET_H
#define WEBPOD_WASIX_SYS_SOCKET_H
#include_next <sys/socket.h>
#ifdef __wasip1__
#ifdef __cplusplus
extern "C" {
#endif

#define PF_UNIX AF_UNIX
#define PF_LOCAL AF_UNIX
#define AF_LOCAL AF_UNIX
#define SOCK_RAW 3
#define SOCK_SEQPACKET 4

#define SO_REUSEADDR 2
#define SO_ERROR 4
#define SO_BROADCAST 6
#define SO_SNDBUF 7
#define SO_RCVBUF 8
#define SO_KEEPALIVE 9
#define SO_LINGER 13
#define SO_REUSEPORT 15
#define SO_ACCEPTCONN 30
#define SO_PROTOCOL 38
#define SO_DOMAIN 39
#define SO_RCVTIMEO 66
#define SO_SNDTIMEO 67
#define SOL_IP 0
#define SOL_UDP 17
#define SOL_IPV6 41
#define SOMAXCONN 128
#define MSG_DONTWAIT 0x0040
#define MSG_NOSIGNAL 0x4000

int socket(int, int, int);
int bind(int, const struct sockaddr *, socklen_t);
int listen(int, int);
int connect(int, const struct sockaddr *, socklen_t);
int getsockname(int, struct sockaddr *__restrict, socklen_t *__restrict);
int getpeername(int, struct sockaddr *__restrict, socklen_t *__restrict);
ssize_t sendto(int, const void *, size_t, int, const struct sockaddr *, socklen_t);
ssize_t recvfrom(int, void *__restrict, size_t, int, struct sockaddr *__restrict, socklen_t *__restrict);
int setsockopt(int, int, int, const void *, socklen_t);

#ifdef __cplusplus
}
#endif
#endif
#endif
