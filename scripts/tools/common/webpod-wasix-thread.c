/* webpod-wasix: threads on wasix-lite (common/webpod-wasix.h; the threads build alone, WEBPOD_WASIX_THREADS): a new
 * thread starts with its creator's signal mask, as POSIX has it (wasi-libc's pthread_create, which has no signals,
 * gives it none). pthread_create, linked with -Wl,--wrap=pthread_create (WEBPOD_WASIX_THREADS_LIBS), takes the mask
 * and sets it in the thread before its start routine; a program without webpod-wasix's signals (webpod-wasix-signal.c)
 * has no mask, and its pthread_create is wasi-libc's. C11's thrd_create, which calls wasi-libc's own, starts a thread
 * with none blocked. The threads themselves are wasi-libc's: its import wasi.thread-spawn and export
 * wasi_thread_start (wasi-threads), on the module's shared memory (docs/design/wasix-lite.md §2.4). */
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdlib.h>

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
