/* git on wasm32-wasip1 (scripts/tools/git/build.sh): force-included after common/include/webpod-posix.h; what git calls
 * beyond it and libwebpod-wasix, implemented in compat.c. */
#ifndef WEBPOD_GIT_COMPAT_H
#define WEBPOD_GIT_COMPAT_H
#include <sys/types.h>
#include <sys/stat.h>

/* WASI p1 has no mode bits (wasi-libc's chmod fails with ENOSYS): a file system without them, where git's chmod of
 * a file it wrote (config, lock files, packs) has nothing to change; core.filemode is false. */
int webpod_git_chmod(const char *, mode_t);
int webpod_git_fchmod(int, mode_t);
#define chmod webpod_git_chmod
#define fchmod webpod_git_fchmod
#endif
