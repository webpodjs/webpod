/* webpod-wasix: mmap, munmap, mprotect and msync (common/webpod-wasix.h), in place of wasi-libc's emulation
 * (libwasi-emulated-mman: this member has its mmap, munmap and mprotect, and the msync it lacks). As there, a mapping
 * is memory of the heap, an anonymous one zeroed, a file's read into it with pread when it is mapped (what is past the
 * file's end zero). A shared mapping that can be written (MAP_SHARED, PROT_WRITE) is written back to its file, from a
 * duplicate of its fd (the kernel keeps the file too), by msync and by munmap, up to the file's end (as the pages of
 * a file do not make it longer): its writes are the file's then, not at once, and no other process or read() sees
 * them before. A private mapping's writes are its own. No MAP_FIXED, PROT_NONE or PROT_EXEC (EINVAL); munmap of a
 * whole mapping (EINVAL otherwise); msync and mprotect of a range in one (ENOMEM otherwise); mprotect changes nothing
 * (a read-only mapping can be written: wasm memory has no protection). */
#define _WASI_EMULATED_MMAN
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#ifdef _REENTRANT
#include <pthread.h>
#endif

static struct map {
  struct map *next;
  char *addr;
  size_t len;
  /* a shared mapping's that can be written: its file's duplicate fd and offset; else -1 */
  int fd;
  off_t off;
} *maps;
#ifdef _REENTRANT
static pthread_mutex_t maps_lock = PTHREAD_MUTEX_INITIALIZER;
#define MAPS_LOCK() pthread_mutex_lock(&maps_lock)
#define MAPS_UNLOCK() pthread_mutex_unlock(&maps_lock)
#else
#define MAPS_LOCK() (void)0
#define MAPS_UNLOCK() (void)0
#endif

/* the mapping [addr, addr + len) is in (held: MAPS_LOCK) */
static struct map **find(const void *addr, size_t len) {
  const char *a = addr;
  for (struct map **m = &maps; *m; m = &(*m)->next)
    if ((*m)->addr <= a && a <= (*m)->addr + (*m)->len && len <= (size_t)((*m)->addr + (*m)->len - a)) return m;
  return NULL;
}

static int fail(int e) {
  errno = e;
  return -1;
}

/* [p, p + len) of m to its file, up to the file's end */
static int write_back(struct map *m, const char *p, size_t len) {
  struct stat st;
  if (fstat(m->fd, &st)) return -1;
  off_t at = m->off + (p - m->addr);
  if (at >= st.st_size) return 0;
  if ((off_t)len > st.st_size - at) len = (size_t)(st.st_size - at);
  while (len) {
    ssize_t n = pwrite(m->fd, p, len, at);
    if (n < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    p += n;
    at += n;
    len -= (size_t)n;
  }
  return 0;
}

void *mmap(void *addr, size_t len, int prot, int flags, int fd, off_t off) {
  (void)addr;
  int share = flags & (MAP_PRIVATE | MAP_SHARED);
  if (!len || (share != MAP_PRIVATE && share != MAP_SHARED) || (flags & MAP_FIXED) || prot == PROT_NONE ||
      (prot & PROT_EXEC) || off < 0) {
    errno = EINVAL;
    return MAP_FAILED;
  }
  int dup_fd = -1;
  if (!(flags & MAP_ANON)) {
    int fl = fcntl(fd, F_GETFL);
    if (fl < 0) return MAP_FAILED;
    int acc = fl & O_ACCMODE;
    if (acc == O_WRONLY || (share == MAP_SHARED && (prot & PROT_WRITE) && acc != O_RDWR)) {
      errno = EACCES;
      return MAP_FAILED;
    }
    if (share == MAP_SHARED && (prot & PROT_WRITE) && (dup_fd = fcntl(fd, F_DUPFD_CLOEXEC, 0)) < 0) return MAP_FAILED;
  }
  struct map *m = malloc(sizeof *m);
  char *p = malloc(len);
  if (!m || !p) {
    free(m);
    free(p);
    if (dup_fd >= 0) close(dup_fd);
    errno = ENOMEM;
    return MAP_FAILED;
  }
  size_t got = 0;
  while (!(flags & MAP_ANON) && got < len) {
    ssize_t n = pread(fd, p + got, len - got, off + (off_t)got);
    if (n < 0 && errno == EINTR) continue;
    if (n < 0) {
      int e = errno;
      free(m);
      free(p);
      if (dup_fd >= 0) close(dup_fd);
      errno = e;
      return MAP_FAILED;
    }
    if (!n) break;
    got += (size_t)n;
  }
  memset(p + got, 0, len - got);
  *m = (struct map){NULL, p, len, dup_fd, off};
  MAPS_LOCK();
  m->next = maps;
  maps = m;
  MAPS_UNLOCK();
  return p;
}

int munmap(void *addr, size_t len) {
  MAPS_LOCK();
  struct map **at = find(addr, len);
  if (!at || (*at)->addr != addr || (*at)->len != len) {
    MAPS_UNLOCK();
    return fail(EINVAL);
  }
  struct map *m = *at;
  *at = m->next;
  MAPS_UNLOCK();
  if (m->fd >= 0) {
    /* (munmap reports no error of the file's, as the kernel's writeback) */
    int e = errno;
    write_back(m, m->addr, m->len);
    close(m->fd);
    errno = e;
  }
  free(m->addr);
  free(m);
  return 0;
}

int msync(void *addr, size_t len, int flags) {
  if ((flags & ~(MS_ASYNC | MS_SYNC | MS_INVALIDATE)) || (flags & (MS_ASYNC | MS_SYNC)) == (MS_ASYNC | MS_SYNC))
    return fail(EINVAL);
  MAPS_LOCK();
  struct map **at = find(addr, len);
  if (!at) {
    MAPS_UNLOCK();
    return fail(ENOMEM);
  }
  struct map *m = *at;
  int r = m->fd >= 0 ? write_back(m, addr, len) : 0;
  MAPS_UNLOCK();
  return r;
}

int mprotect(void *addr, size_t len, int prot) {
  if (prot & PROT_EXEC) return fail(EINVAL);
  MAPS_LOCK();
  struct map **at = find(addr, len);
  MAPS_UNLOCK();
  return at ? 0 : fail(ENOMEM);
}
