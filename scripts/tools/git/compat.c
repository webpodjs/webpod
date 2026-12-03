/* What git calls that neither wasi-libc, libwebpod-wasix nor common/webpod-posix.c has (compat.h, include/). */
#include <sys/stat.h>
#include "compat.h"

#undef chmod
#undef fchmod
int webpod_git_chmod(const char *path, mode_t mode) { struct stat st; (void)mode; return stat(path, &st); }
int webpod_git_fchmod(int fd, mode_t mode) { struct stat st; (void)mode; return fstat(fd, &st); }
