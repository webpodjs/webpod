/* webpod-wasix: threads on wasix-lite (common/webpod-wasix.h; the threads build alone, WEBPOD_WASIX_THREADS): a new
 * thread starts with its creator's signal mask, as POSIX has it (wasi-libc's pthread_create, which has no signals,
 * gives it none). pthread_create, linked with -Wl,--wrap=pthread_create (WEBPOD_WASIX_THREADS_LIBS), takes the mask
 * and sets it in the thread before its start routine; a program without webpod-wasix's signals (webpod-wasix-signal.c)
 * has no mask, and its pthread_create is wasi-libc's. C11's thrd_create, which calls wasi-libc's own, starts a thread
 * with none blocked. The threads themselves are wasi-libc's: its import wasi.thread-spawn and export
 * wasi_thread_start (wasi-threads), on the module's shared memory (docs/design/wasix-lite.md §2.4).
 * Its futex waits (wasi-libc's __wasilibc_futex_wait, under pthread's mutexes, conditions and joins and the
 * semaphores: memory.atomic.wait32, which no signal interrupts) are in slices of 100 ms here, wasi-libc's weak
 * __wasilibc_futex_wait_maybe_busy taken: between two, a sched_yield, at whose return the runner gives the thread the
 * signals it has for it (a process's to the main thread, §2.4), their handlers or their default action (a SIGTERM
 * ends a process whose main thread waits in a join); a wait in which a handler ran answers EINTR, as Linux's futex
 * wait does, which sem_wait and sem_timedwait return (CPython's locks: a KeyboardInterrupt), pthread's mutexes,
 * conditions and joins waiting again. Otherwise the instruction's answers: 0 woken, EWOULDBLOCK not equal,
 * ETIMEDOUT its time used up. */
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <wasi/api.h>

/* (weak: linked only when the program has webpod-wasix's signals for other reasons) */
extern int sigprocmask(int, const sigset_t *restrict, sigset_t *restrict) __attribute__((__weak__));
int __real_pthread_create(pthread_t *restrict, const pthread_attr_t *restrict, void *(*)(void *), void *restrict);

struct start {
  void *(*routine)(void *);
  void *arg;
  sigset_t mask;
};

static void *start(void *p) {
  struct start s = *(struct start *)p;
  free(p);
  sigprocmask(SIG_SETMASK, &s.mask, NULL);
  return s.routine(s.arg);
}

int __wrap_pthread_create(pthread_t *restrict thread, const pthread_attr_t *restrict attr, void *(*routine)(void *),
                          void *restrict arg) {
  if (!sigprocmask) return __real_pthread_create(thread, attr, routine, arg);
  struct start *s = malloc(sizeof *s);
  if (!s) return EAGAIN;
  s->routine = routine;
  s->arg = arg;
  sigprocmask(SIG_BLOCK, NULL, &s->mask);
  int e = __real_pthread_create(thread, attr, start, s);
  if (e) free(s);
  return e;
}

/* (weak: a program without webpod-wasix's signals has no handlers) */
extern unsigned __webpod_wasix_handled(void) __attribute__((__weak__));
#define SLICE_NS 100000000LL

int __wasilibc_futex_wait_maybe_busy(volatile void *addr, int val, int64_t max_wait_ns) {
  unsigned before = __webpod_wasix_handled ? __webpod_wasix_handled() : 0;
  __wasi_timestamp_t start = 0, now = 0;
  if (max_wait_ns >= 0) (void)__wasi_clock_time_get(__WASI_CLOCKID_MONOTONIC, 1, &start);
  for (;;) {
    int64_t slice = SLICE_NS;
    if (max_wait_ns >= 0) {
      (void)__wasi_clock_time_get(__WASI_CLOCKID_MONOTONIC, 1, &now);
      int64_t left = max_wait_ns - (int64_t)(now - start);
      if (left <= 0) return -ETIMEDOUT;
      if (left < slice) slice = left;
    }
    int r = __builtin_wasm_memory_atomic_wait32((int *)addr, val, slice);
    if (r == 0) return 0;
    if (r == 1) return -EWOULDBLOCK;
    (void)__wasi_sched_yield();
    if (__webpod_wasix_handled && __webpod_wasix_handled() != before) return -EINTR;
  }
}
