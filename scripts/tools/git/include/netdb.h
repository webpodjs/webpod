/* Name lookups for git's connect.c (NO_IPV6: gethostbyname), compat.c: nothing is found (no network). */
#ifndef WEBPOD_GIT_NETDB_H
#define WEBPOD_GIT_NETDB_H
#include <sys/socket.h>
#include <netinet/in.h>
struct hostent { char *h_name; char **h_aliases; int h_addrtype; int h_length; char **h_addr_list; };
#define h_addr h_addr_list[0]
struct servent { char *s_name; char **s_aliases; int s_port; char *s_proto; };
#define NO_RECOVERY 3
extern int h_errno;
struct hostent *gethostbyname(const char *);
struct servent *getservbyname(const char *, const char *);
const char *hstrerror(int);
/* wasi-libc's p1 headers have no socket creation: these fail (ENOSYS). */
#ifndef SO_KEEPALIVE
#define SO_KEEPALIVE 9
#endif
int socket(int, int, int);
int connect(int, const struct sockaddr *, socklen_t);
int setsockopt(int, int, int, const void *, socklen_t);
#endif
