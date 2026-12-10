// Loaded into native QEMU (LD_PRELOAD) by `webpod-build snapshot` for the self-check's resume: records the order in
// which the resumed guest (and QEMU) first touch its RAM, for the RAM's pack (hot chunks first, docs/design/
// snapshot.md). Linux only (userfaultfd).
//
// QEMU maps the guest RAM from WEBPOD_TOUCH_RAM, an empty file of the RAM's size in /dev/shm (shmem: userfaultfd's
// missing faults work there). That mapping is registered with userfaultfd; a thread fills each page from
// WEBPOD_TOUCH_SRC (the snapshot's RAM image) at its first touch, and appends its index (4 KiB pages) to
// WEBPOD_TOUCH_LOG, one decimal per line. Without userfaultfd (it needs root or vm.unprivileged_userfaultfd=1: not
// UFFD_USER_MODE_ONLY, which would leave QEMU's own reads into guest RAM, preadv of disk and 9P data, to fault in
// pages of zeros) the RAM is copied in whole at once and the log says why ("#unavailable"); should serving the faults
// fail later, every page not in yet is copied in and the log says so too ("#error"). The check then runs as without
// this, and webpod-build keeps the pack in chunk order.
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

static size_t span;

/// Page `off` of the image into the mapping through userfaultfd (one in already: fine).
static int fill(uint64_t off) {
  static char page[PAGE] __attribute__((aligned(PAGE)));
  ssize_t n = pread(src, page, PAGE, (off_t)off);
  memset(page + (n > 0 ? n : 0), 0, PAGE - (n > 0 ? n : 0));
  struct uffdio_copy c = {.dst = (uint64_t)(uintptr_t)base + off, .src = (uint64_t)(uintptr_t)page, .len = PAGE, .mode = 0};
  return ioctl(uffd, UFFDIO_COPY, &c) == 0 || errno == EEXIST ? 0 : -1;
}

/// Calls `each` with the start and length of each run of data in the image (its holes are zeros).
static void each_data(void (*each)(uint64_t, uint64_t)) {
  off_t at = 0;
  while (at < (off_t)span) {
    off_t d = lseek(src, at, SEEK_DATA);
    if (d < 0 || d >= (off_t)span) break;
    off_t h = lseek(src, d, SEEK_HOLE);
    if (h < 0 || h > (off_t)span) h = (off_t)span;
    each((uint64_t)d, (uint64_t)(h - d));
    at = h;
  }
}

static void fill_run(uint64_t off, uint64_t len) {
  for (uint64_t at = off & ~(uint64_t)(PAGE - 1); at < off + len; at += PAGE) fill(at);
}

/// Serving the faults failed: the image's data goes in now, and closing the userfaultfd wakes what waits and leaves
/// the rest of the RAM to shmem's zeros, so that QEMU waits for nothing.
static void *give_up(const char *why) {
  fprintf(out, "#error %s: %s\n", why, strerror(errno));
  fflush(out);
  each_data(fill_run);
  close(uffd);
  return NULL;
}

static void *serve(void *arg) {
  (void)arg;
  for (;;) {
    struct pollfd p = {.fd = uffd, .events = POLLIN};
    if (poll(&p, 1, -1) < 0) {
      if (errno == EINTR) continue;
      return give_up("poll");
    }
    struct uffd_msg m;
    if (read(uffd, &m, sizeof m) != sizeof m) {
      if (errno == EAGAIN || errno == EINTR) continue;
      return give_up("read");
    }
    if (m.event != UFFD_EVENT_PAGEFAULT) continue;
    uint64_t off = (m.arg.pagefault.address & ~(uint64_t)(PAGE - 1)) - (uint64_t)(uintptr_t)base;
    if (fill(off)) return give_up("UFFDIO_COPY");
    fprintf(out, "%llu\n", (unsigned long long)(off / PAGE));
    fflush(out);
  }
}

/// The image's data into the mapping (its holes are the mapping's zeros already).
static void copy_run(uint64_t off, uint64_t len) {
  for (uint64_t at = off; at < off + len;) {
    ssize_t n = pread(src, base + at, off + len - at, (off_t)at);
    if (n <= 0) break;
    at += (uint64_t)n;
  }
}

static void *watch(void *p, size_t len, int fd) {
  const char *ram = getenv("WEBPOD_TOUCH_RAM");
  struct stat a, b;
  if (p == MAP_FAILED || fd < 0 || !ram || base || fstat(fd, &a) || stat(ram, &b) || a.st_ino != b.st_ino || a.st_dev != b.st_dev)
    return p;
  base = p;
  span = len;
  src = open(getenv("WEBPOD_TOUCH_SRC"), O_RDONLY | O_CLOEXEC);
  out = fopen(getenv("WEBPOD_TOUCH_LOG"), "w");
  struct uffdio_api api = {.api = UFFD_API, .features = 0};
  struct uffdio_register reg = {.range = {.start = (uint64_t)(uintptr_t)p, .len = len}, .mode = UFFDIO_REGISTER_MODE_MISSING};
  pthread_t t;
  const char *step = src < 0 ? "WEBPOD_TOUCH_SRC" : !out ? "WEBPOD_TOUCH_LOG" : NULL;
  if (!step && (uffd = (int)syscall(SYS_userfaultfd, O_CLOEXEC | O_NONBLOCK)) < 0) step = "userfaultfd";
  if (!step && ioctl(uffd, UFFDIO_API, &api)) step = "UFFDIO_API";
  if (!step && ioctl(uffd, UFFDIO_REGISTER, &reg)) step = "UFFDIO_REGISTER";
  if (!step && pthread_create(&t, NULL, serve, NULL)) step = "pthread_create";
  if (step) {
    if (out) {
      fprintf(out, "#unavailable %s: %s\n", step, strerror(errno));
      fflush(out);
    }
    if (src >= 0) each_data(copy_run);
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
