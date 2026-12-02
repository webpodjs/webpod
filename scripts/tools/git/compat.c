/* What git calls that neither wasi-libc nor common/webpod-posix.c has (compat.h, include/). No network here: name
 * lookups find nothing, sockets fail (git:// and ssh:// report that they cannot connect). */
#include <errno.h>
#include <stddef.h>
#include <wasi/api.h>
#include <sys/stat.h>
#include "compat.h"
#include "include/netdb.h"

#undef chmod
#undef fchmod
#undef dup2
int webpod_git_chmod(const char *path, mode_t mode) { struct stat st; (void)mode; return stat(path, &st); }
int webpod_git_fchmod(int fd, mode_t mode) { struct stat st; (void)mode; return fstat(fd, &st); }

int webpod_git_dup2(int fd, int to) {
  if (fd == to) return to;
  int err = __wasi_fd_renumber(fd, to);
  if (err) { errno = err; return -1; }
  return to;
}

int h_errno;
struct hostent *gethostbyname(const char *name) { (void)name; h_errno = NO_RECOVERY; return NULL; }
struct servent *getservbyname(const char *name, const char *proto) { (void)name; (void)proto; return NULL; }
const char *hstrerror(int err) { (void)err; return "no network in a WASI program"; }
int socket(int domain, int type, int protocol) { (void)domain; (void)type; (void)protocol; errno = ENOSYS; return -1; }
int connect(int fd, const struct sockaddr *addr, socklen_t len) { (void)fd; (void)addr; (void)len; errno = ENOSYS; return -1; }
int setsockopt(int fd, int level, int name, const void *value, socklen_t len) { (void)fd; (void)level; (void)name; (void)value; (void)len; errno = ENOSYS; return -1; }
