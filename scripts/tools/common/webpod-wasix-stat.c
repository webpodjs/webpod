/* webpod-wasix: a file's mode bits on wasix-lite (common/webpod-wasix.h), where WASI preview 1's filestat has none:
 * host-exec's runner puts them in its padding (the 7 bytes after filetype: a u32 at offset 20, WEBPOD_FILESTAT_MODE |
 * (st_mode & 07777)), as agreed in; elsewhere (Wasmer, node's WASI) the padding is 0 and
 * nothing changes. fstat, fstatat (stat, lstat) and faccessat (access) as wasi-libc's wasip1 ones (wasi-sdk 34's
 * cloudlibc sys/stat/fstat.c, fstatat.c, stat_impl.h and unistd/faccessat.c; BSD-2-Clause, Copyright (c) 2015-2016
 * Nuxi, https://nuxi.nl/), each replacing that member, with the bits in st_mode, and access's X_OK as root's (the one
 * user): a directory is searchable, a file executable when one of its x bits is set; R_OK and W_OK as before (the
 * rights of the directory's fd). */
#include <errno.h>
#include <fcntl.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include <wasi/api.h>
#include "webpod-wasix.h"

_Static_assert(__builtin_offsetof(__wasi_filestat_t, filetype) == 16 && __builtin_offsetof(__wasi_filestat_t, nlink) == 24,
               "preview 1's filestat: the padding after filetype");

/* the runner's mode bits of a filestat, or -1 */
static int mode_bits(const __wasi_filestat_t *in) {
  uint32_t m;
  memcpy(&m, (const char *)in + WEBPOD_FILESTAT_MODE_OFFSET, sizeof m);
  return m & WEBPOD_FILESTAT_MODE ? (int)(m & 07777) : -1;
}

static struct timespec timespec_of(__wasi_timestamp_t t) {
  return (struct timespec){.tv_sec = t / 1000000000, .tv_nsec = t % 1000000000};
}

static void to_public_stat(const __wasi_filestat_t *in, struct stat *out) {
  *out = (struct stat){
      .st_dev = in->dev,
      .st_ino = in->ino,
      .st_nlink = in->nlink,
      .st_size = in->size,
      .st_atim = timespec_of(in->atim),
      .st_mtim = timespec_of(in->mtim),
      .st_ctim = timespec_of(in->ctim),
  };
  switch (in->filetype) {
    case __WASI_FILETYPE_BLOCK_DEVICE:
      break;
    case __WASI_FILETYPE_CHARACTER_DEVICE:
      out->st_mode |= S_IFCHR;
      break;
    case __WASI_FILETYPE_DIRECTORY:
      out->st_mode |= S_IFDIR;
      break;
    case __WASI_FILETYPE_REGULAR_FILE:
      out->st_mode |= S_IFREG;
      break;
    case __WASI_FILETYPE_SOCKET_DGRAM:
    case __WASI_FILETYPE_SOCKET_STREAM:
      out->st_mode |= S_IFSOCK;
      break;
    case __WASI_FILETYPE_SYMBOLIC_LINK:
      out->st_mode |= S_IFLNK;
      break;
  }
  int bits = mode_bits(in);
  if (bits >= 0) out->st_mode |= bits;
}

int fstat(int fd, struct stat *buf) {
  __wasi_filestat_t st;
  memset(&st, 0, sizeof st);
  __wasi_errno_t error = __wasi_fd_filestat_get(fd, &st);
  if (error) {
    errno = error;
    return -1;
  }
  to_public_stat(&st, buf);
  return 0;
}

int __wasilibc_nocwd_fstatat(int fd, const char *restrict path, struct stat *restrict buf, int flag) {
  __wasi_lookupflags_t lookup = flag & AT_SYMLINK_NOFOLLOW ? 0 : __WASI_LOOKUPFLAGS_SYMLINK_FOLLOW;
  __wasi_filestat_t st;
  memset(&st, 0, sizeof st);
  __wasi_errno_t error = __wasi_path_filestat_get(fd, lookup, path, &st);
  if (error) {
    errno = error;
    return -1;
  }
  to_public_stat(&st, buf);
  return 0;
}

int __wasilibc_nocwd_faccessat(int fd, const char *path, int amode, int flag) {
  if ((amode & ~(F_OK | R_OK | W_OK | X_OK)) != 0 || (flag & ~AT_EACCESS) != 0) {
    errno = EINVAL;
    return -1;
  }
  __wasi_filestat_t file;
  memset(&file, 0, sizeof file);
  __wasi_errno_t error = __wasi_path_filestat_get(fd, __WASI_LOOKUPFLAGS_SYMLINK_FOLLOW, path, &file);
  if (error) {
    errno = error;
    return -1;
  }
  if (amode != 0) {
    /* the rights the directory's fd gives what is opened through it */
    __wasi_fdstat_t directory;
    error = __wasi_fd_fdstat_get(fd, &directory);
    if (error) {
      errno = error;
      return -1;
    }
    __wasi_rights_t min = 0;
    if (amode & R_OK) min |= file.filetype == __WASI_FILETYPE_DIRECTORY ? __WASI_RIGHTS_FD_READDIR : __WASI_RIGHTS_FD_READ;
    if (amode & W_OK) min |= __WASI_RIGHTS_FD_WRITE;
    if ((min & directory.fs_rights_inheriting) != min) {
      errno = EACCES;
      return -1;
    }
    /* X_OK: root's, of the runner's bits (none known: as wasi-libc, which grants it) */
    int bits = mode_bits(&file);
    if ((amode & X_OK) && bits >= 0 && file.filetype != __WASI_FILETYPE_DIRECTORY && !(bits & 0111)) {
      errno = EACCES;
      return -1;
    }
  }
  return 0;
}
