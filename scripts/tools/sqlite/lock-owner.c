// The dot-file lock of SQLite's WASI build (<db>.lock: unix-dotfile's mkdir and rmdir) in the form of webpod's host
// processes' locks (packages/host-exec/src/host-lock.js): a symbolic link to its owner,
// "<pid>.<tid>.<session>.<time>.<random>", the first three of which the runner gives (webpod's node:wasi: this process,
// WEBPOD_LOCK_OWNER). Host processes (node:sqlite, better-sqlite3) then see the lock as this process's, which they do
// not take over while it runs (they take over one that names no owner once it is 10 s old), and take over once it is
// gone (killed). Without WEBPOD_LOCK_OWNER (wasmtime, node's own WASI, the guest) it is SQLite's own directory.
// The shell's SQLITE_EXTRA_INIT: the unix VFS's mkdir, rmdir and access of a path that ends in ".lock".
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include "sqlite3.h"

static char owner[64];

static int isLock(const char *path) {
  size_t n = strlen(path);
  return n > 5 && strcmp(path + n - 5, ".lock") == 0;
}
static void base36(char *out, unsigned long long v) {
  char b[16];
  int n = 0;
  do { b[n++] = "0123456789abcdefghijklmnopqrstuvwxyz"[v % 36]; v /= 36; } while (v);
  while (n) *out++ = b[--n];
  *out = 0;
}
// A lock taken: the symbolic link to this process, made in one step (EEXIST when another has it, as mkdir's).
static int lockMkdir(const char *path, mode_t mode) {
  if (!isLock(path)) return mkdir(path, mode);
  char name[128], t[16], r[16];
  struct timespec ts;
  unsigned int random = 0;
  clock_gettime(CLOCK_REALTIME, &ts);
  getentropy(&random, sizeof random);
  base36(t, (unsigned long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000);
  base36(r, random);
  snprintf(name, sizeof name, "%s.%s.%s", owner, t, r);
  return symlink(name, path);
}
// A lock let go: its link removed (a directory, SQLite's own, as rmdir does).
static int lockRmdir(const char *path) {
  struct stat st;
  if (isLock(path) && lstat(path, &st) == 0 && S_ISLNK(st.st_mode)) return unlink(path);
  return rmdir(path);
}
// Whether a lock is there: the link, not what it names (its owner, no file).
static int lockAccess(const char *path, int mode) {
  struct stat st;
  if (mode == F_OK && isLock(path)) return lstat(path, &st);
  return access(path, mode);
}

// "<pid>.<tid>.<session>": digits, digits, lowercase hex or "-" (host-lock.js's OWNER).
static int digits(const char **p) {
  const char *s = *p;
  while (**p >= '0' && **p <= '9') (*p)++;
  return *p > s;
}
static int valid(const char *o) {
  if (!digits(&o) || *o++ != '.' || !digits(&o) || *o++ != '.') return 0;
  if (*o == '-') return o[1] == 0;
  const char *s = o;
  while ((*o >= '0' && *o <= '9') || (*o >= 'a' && *o <= 'f')) o++;
  return o > s && *o == 0;
}

int sqlite3_wp_lock_init(const char *unused) {
  (void)unused;
  const char *o = getenv("WEBPOD_LOCK_OWNER");
  if (!o || strlen(o) >= sizeof owner || !valid(o)) return SQLITE_OK;
  strcpy(owner, o);
  sqlite3_vfs *vfs = sqlite3_vfs_find("unix-dotfile");
  if (!vfs || !vfs->xSetSystemCall) return SQLITE_OK;
  vfs->xSetSystemCall(vfs, "mkdir", (sqlite3_syscall_ptr)lockMkdir);
  vfs->xSetSystemCall(vfs, "rmdir", (sqlite3_syscall_ptr)lockRmdir);
  vfs->xSetSystemCall(vfs, "access", (sqlite3_syscall_ptr)lockAccess);
  return SQLITE_OK;
}
