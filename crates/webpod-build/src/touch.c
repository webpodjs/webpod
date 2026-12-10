// Loaded into native QEMU (LD_PRELOAD) by `webpod-build snapshot` for the self-check's resume: records the order in
// which the resumed guest (and QEMU) first touch its RAM, for the RAM's pack (hot chunks first, docs/design/
// snapshot.md). Linux only (userfaultfd).
//
// QEMU maps the guest RAM from WEBPOD_TOUCH_RAM, an empty file of the RAM's size in /dev/shm (shmem: userfaultfd's
// missing faults work there). That mapping is registered with userfaultfd; a thread fills each page from
// WEBPOD_TOUCH_SRC (the snapshot's RAM image) at its first touch, and appends its index (4 KiB pages) to
// WEBPOD_TOUCH_LOG, one decimal per line. When userfaultfd is not available the RAM is copied in whole at once and
// the log stays empty: the check runs as without this.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/userfaultfd.h>
#include <poll.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <unistd.h>

#define PAGE 4096

static void *(*real_mmap)(void *, size_t, int, int, int, off_t);
static int uffd = -1, src = -1;
static char *base;
static FILE *out;

static void *serve(void *arg) {
  (void)arg;
  static char page[PAGE] __attribute__((aligned(PAGE)));
  for (;;) {
    struct pollfd p = {.fd = uffd, .events = POLLIN};
    if (poll(&p, 1, -1) < 0) {
      if (errno == EINTR) continue;
      return NULL;
    }
    struct uffd_msg m;
    if (read(uffd, &m, sizeof m) != sizeof m) {
      if (errno == EAGAIN || errno == EINTR) continue;
      return NULL;
    }
    if (m.event != UFFD_EVENT_PAGEFAULT) continue;
    uint64_t addr = m.arg.pagefault.address & ~(uint64_t)(PAGE - 1);
    uint64_t off = addr - (uint64_t)(uintptr_t)base;
    ssize_t n = pread(src, page, PAGE, (off_t)off);
    memset(page + (n > 0 ? n : 0), 0, PAGE - (n > 0 ? n : 0));
    struct uffdio_copy c = {.dst = addr, .src = (uint64_t)(uintptr_t)page, .len = PAGE, .mode = 0};
    if (ioctl(uffd, UFFDIO_COPY, &c) && errno != EEXIST) continue;
    fprintf(out, "%llu\n", (unsigned long long)(off / PAGE));
    fflush(out);
  }
}

/// The whole image into the mapping: what QEMU would have read from the file itself.
static void copy_in(void *p, size_t len) {
  for (size_t at = 0; at < len;) {
    ssize_t n = pread(src, (char *)p + at, len - at, (off_t)at);
    if (n <= 0) break;
    at += (size_t)n;
  }
}

static void *watch(void *p, size_t len, int fd) {
  const char *ram = getenv("WEBPOD_TOUCH_RAM");
  struct stat a, b;
  if (p == MAP_FAILED || fd < 0 || !ram || base || fstat(fd, &a) || stat(ram, &b) || a.st_ino != b.st_ino || a.st_dev != b.st_dev)
    return p;
  base = p;
  src = open(getenv("WEBPOD_TOUCH_SRC"), O_RDONLY | O_CLOEXEC);
  out = fopen(getenv("WEBPOD_TOUCH_LOG"), "w");
  struct uffdio_api api = {.api = UFFD_API, .features = 0};
  struct uffdio_register reg = {.range = {.start = (uint64_t)(uintptr_t)p, .len = len}, .mode = UFFDIO_REGISTER_MODE_MISSING};
  pthread_t t;
  if (src < 0 || !out || (uffd = (int)syscall(SYS_userfaultfd, O_CLOEXEC | O_NONBLOCK)) < 0 || ioctl(uffd, UFFDIO_API, &api) ||
      ioctl(uffd, UFFDIO_REGISTER, &reg) || pthread_create(&t, NULL, serve, NULL)) {
    if (src >= 0) copy_in(p, len);
    return p;
  }
  pthread_detach(t);
  return p;
}

void *mmap(void *addr, size_t len, int prot, int flags, int fd, off_t off) {
  if (!real_mmap) real_mmap = (void *(*)(void *, size_t, int, int, int, off_t))dlsym(RTLD_NEXT, "mmap");
  return watch(real_mmap(addr, len, prot, flags, fd, off), len, fd);
}

void *mmap64(void *addr, size_t len, int prot, int flags, int fd, off_t off) __attribute__((alias("mmap")));
