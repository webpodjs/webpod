/* webpod-wasix: signals on wasix-lite (common/webpod-wasix.h). The runner calls the export __wasm_signal for each
 * signal that comes (a kill of the process, a timer's SIGALRM, SIGPIPE; registered with callback_signal at start), at
 * a call's return or in a wait: the program's handler runs there, and the answer tells the runner what the call does
 * next (WASIX_SIGNAL_*: EINTR, go on, or the default action, which the runner takes: the process ends as by the
 * signal).
 * The dispositions and the mask are the process's (one thread); what a parent ignored (proc_signals_get) starts
 * ignored. raise delivers to the program at once, as the kernel does to a process that raises a signal not blocked.
 * Replaces wasi-libc's emulation (libwasi-emulated-signal's signal.c: signal, raise, SIG_IGN, SIG_ERR).
 * With threads (the threads build, -pthread: _REENTRANT): the dispositions are the process's, under a lock; the mask
 * and the signals held are a thread's (a new thread starts with its creator's mask: webpod-wasix-thread.c). The runner
 * calls __wasm_signal on the main thread (the one of _start) for a signal of the process's (a kill, SIGALRM, SIGCHLD),
 * on a thread for its own (the SIGPIPE of its write): the handler runs there (docs/design/wasix-lite.md §2.4); a
 * signal the main thread blocks is held for it, even if another thread does not block it. raise, and kill of the
 * process itself, are the calling thread's, at once. pthread_sigmask is sigprocmask (without threads too). */
#include <errno.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>
#include "webpod-wasix.h"
#ifdef _REENTRANT
#include <pthread.h>
#endif

void __SIG_IGN(int sig) { (void)sig; }
void __SIG_ERR(int sig) { (void)sig; }

static struct sigaction actions[_NSIG];
#ifdef _REENTRANT
/* (no runner's call while it is held: no handler runs in it) */
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
/* the handlers run on this thread: a futex wait in which one ran answers EINTR (webpod-wasix-thread.c) */
static _Thread_local unsigned handled;
unsigned __webpod_wasix_handled(void) { return handled; }
#define ACTIONS_LOCK() pthread_mutex_lock(&lock)
#define ACTIONS_UNLOCK() pthread_mutex_unlock(&lock)
static _Thread_local sigset_t blocked, pending;
#else
#define ACTIONS_LOCK() (void)0
#define ACTIONS_UNLOCK() (void)0
static sigset_t blocked, pending;
#endif

static int valid(int sig) { return sig > 0 && sig < _NSIG; }
static int bad(void) {
  errno = EINVAL;
  return -1;
}

int sigemptyset(sigset_t *s) {
  memset(s, 0, sizeof *s);
  return 0;
}
int sigfillset(sigset_t *s) {
  memset(s, 0, sizeof *s);
  for (int sig = 1; sig < _NSIG; sig++) s->__bits[(sig - 1) / (8 * sizeof(long))] |= 1UL << ((sig - 1) % (8 * sizeof(long)));
  return 0;
}
int sigaddset(sigset_t *s, int sig) {
  if (!valid(sig)) return bad();
  s->__bits[(sig - 1) / (8 * sizeof(long))] |= 1UL << ((sig - 1) % (8 * sizeof(long)));
  return 0;
}
int sigdelset(sigset_t *s, int sig) {
  if (!valid(sig)) return bad();
  s->__bits[(sig - 1) / (8 * sizeof(long))] &= ~(1UL << ((sig - 1) % (8 * sizeof(long))));
  return 0;
}
int sigismember(const sigset_t *s, int sig) {
  if (!valid(sig)) return bad();
  return !!(s->__bits[(sig - 1) / (8 * sizeof(long))] & (1UL << ((sig - 1) % (8 * sizeof(long)))));
}

/* What the default action of a signal is that is not to end the process: ignore (a child's end, urgent data, a
 * window's size, continue), or stop (no job control: nothing stops a process, so nothing happens). */
static int default_ignores(int sig) {
  switch (sig) {
    case SIGCHLD: case SIGURG: case SIGWINCH: case SIGCONT:
    case SIGSTOP: case SIGTSTP: case SIGTTIN: case SIGTTOU:
      return 1;
    default:
      return 0;
  }
}

static void deliver_pending(void);

#ifdef _REENTRANT
/* sig's disposition; a handler's of SA_RESETHAND reset in the same hold (one thread runs it) */
static struct sigaction disposition(int sig) {
  pthread_mutex_lock(&lock);
  struct sigaction a = actions[sig];
  if (a.sa_handler != SIG_IGN && a.sa_handler != SIG_DFL && (a.sa_flags & SA_RESETHAND)) {
    actions[sig].sa_handler = SIG_DFL;
    actions[sig].sa_flags &= ~SA_SIGINFO;
  }
  pthread_mutex_unlock(&lock);
  return a;
}
#endif

/* A signal not blocked, to the program: ignored, the default action (the runner's), or its handler with the mask
 * sa_mask and the signal itself (but SA_NODEFER), SA_RESETHAND's disposition reset first. */
static int deliver(int sig) {
#ifdef _REENTRANT
  struct sigaction a = disposition(sig);
#else
  struct sigaction a = actions[sig];
#endif
  if (a.sa_handler == SIG_IGN) return WASIX_SIGNAL_RESTART;
  if (a.sa_handler == SIG_DFL) return default_ignores(sig) ? WASIX_SIGNAL_RESTART : WASIX_SIGNAL_DEFAULT;
#ifndef _REENTRANT
  if (a.sa_flags & SA_RESETHAND) {
    actions[sig].sa_handler = SIG_DFL;
    actions[sig].sa_flags &= ~SA_SIGINFO;
  }
#endif
  sigset_t saved = blocked;
  for (size_t i = 0; i < sizeof blocked.__bits / sizeof *blocked.__bits; i++) blocked.__bits[i] |= a.sa_mask.__bits[i];
  if (!(a.sa_flags & SA_NODEFER)) sigaddset(&blocked, sig);
  sigdelset(&blocked, SIGKILL);
  sigdelset(&blocked, SIGSTOP);
#ifdef _REENTRANT
  handled++;
#endif
  if (a.sa_flags & SA_SIGINFO) {
    siginfo_t si;
    memset(&si, 0, sizeof si);
    si.si_signo = sig;
    si.si_code = SI_USER;
    a.sa_sigaction(sig, &si, NULL);
  } else {
    a.sa_handler(sig);
  }
  blocked = saved;
  deliver_pending();
  return a.sa_flags & SA_RESTART ? WASIX_SIGNAL_RESTART : WASIX_SIGNAL_INTERRUPTED;
}

/* A signal the program takes now (raise, one unblocked): its default action is the runner's (proc_raise: the runner
 * comes back to __wasm_signal, whose answer is that default, and ends the process). A runner that does not (one that
 * takes __wasm_signal's answer for nothing, as wasix-libc's is void) has it exit as a shell reports a death by it. */
static void take(int sig) {
  if (sigismember(&blocked, sig)) {
    sigaddset(&pending, sig);
    return;
  }
  if (deliver(sig) == WASIX_SIGNAL_DEFAULT) {
    (void)__wasix_proc_raise(sig);
    _Exit(128 + sig);
  }
}

static void deliver_pending(void) {
  for (int sig = 1; sig < _NSIG; sig++) {
    if (sigismember(&pending, sig) && !sigismember(&blocked, sig)) {
      sigdelset(&pending, sig);
      take(sig);
      sig = 0;
    }
  }
}

__attribute__((__export_name__("__wasm_signal"))) int __wasm_signal(int sig) {
  if (!valid(sig)) return WASIX_SIGNAL_RESTART;
  if (sigismember(&blocked, sig)) {
    sigaddset(&pending, sig);
    return WASIX_SIGNAL_RESTART;
  }
  return deliver(sig);
}

__attribute__((constructor)) static void webpod_wasix_signals(void) {
  uint32_t n = 0;
  if (__wasix_proc_signals_sizes_get((int32_t)(intptr_t)&n) == 0 && n > 0 && n <= 256) {
    uint8_t d[512];
    if (__wasix_proc_signals_get((int32_t)(intptr_t)d) == 0)
      for (uint32_t i = 0; i < n; i++)
        if (valid(d[2 * i]) && d[2 * i + 1] == WASIX_DISPOSITION_IGNORE) actions[d[2 * i]].sa_handler = SIG_IGN;
  }
  __wasix_callback_signal((int32_t)(intptr_t)"__wasm_signal", 13);
}

int sigaction(int sig, const struct sigaction *restrict act, struct sigaction *restrict old) {
  if (!valid(sig) || (act && (sig == SIGKILL || sig == SIGSTOP))) return bad();
  ACTIONS_LOCK();
  if (old) *old = actions[sig];
  if (act) {
    actions[sig] = *act;
    /* (a pending signal now ignored is discarded: with threads, the thread's; another's goes when it comes, ignored) */
    if (act->sa_handler == SIG_IGN || (act->sa_handler == SIG_DFL && default_ignores(sig))) sigdelset(&pending, sig);
  }
  ACTIONS_UNLOCK();
  return 0;
}

/* signal's handlers are BSD's (and musl's): the call it interrupts goes on. */
void (*signal(int sig, void (*handler)(int)))(int) {
  struct sigaction a, old;
  memset(&a, 0, sizeof a);
  a.sa_handler = handler;
  a.sa_flags = SA_RESTART;
  if (sigaction(sig, &a, &old)) return SIG_ERR;
  return old.sa_handler;
}
__attribute__((__weak__, __alias__("signal"))) void (*bsd_signal(int, void (*)(int)))(int);
__attribute__((__weak__, __alias__("signal"))) void (*__sysv_signal(int, void (*)(int)))(int);

int siginterrupt(int sig, int flag) {
  struct sigaction a;
  if (sigaction(sig, NULL, &a)) return -1;
  if (flag) a.sa_flags &= ~SA_RESTART;
  else a.sa_flags |= SA_RESTART;
  return sigaction(sig, &a, NULL);
}

int sigprocmask(int how, const sigset_t *restrict set, sigset_t *restrict old) {
  if (old) *old = blocked;
  if (set) {
    size_t n = sizeof blocked.__bits / sizeof *blocked.__bits;
    switch (how) {
      case SIG_BLOCK: for (size_t i = 0; i < n; i++) blocked.__bits[i] |= set->__bits[i]; break;
      case SIG_UNBLOCK: for (size_t i = 0; i < n; i++) blocked.__bits[i] &= ~set->__bits[i]; break;
      case SIG_SETMASK: blocked = *set; break;
      default: return bad();
    }
    sigdelset(&blocked, SIGKILL);
    sigdelset(&blocked, SIGSTOP);
    deliver_pending();
  }
  return 0;
}

int sigpending(sigset_t *set) {
  *set = pending;
  return 0;
}

/* (with threads, the thread's mask; without, the process's, as POSIX allows) */
int pthread_sigmask(int how, const sigset_t *restrict set, sigset_t *restrict old) {
  int e = errno, r = sigprocmask(how, set, old) ? errno : 0;
  errno = e;
  return r;
}

int raise(int sig) {
  if (sig == 0) return 0;
  if (!valid(sig)) return bad();
  take(sig);
  return 0;
}

/* The process itself (its id, 0, its group); another process through the runner (proc_signal). */
int kill(pid_t pid, int sig) {
  if (sig < 0 || sig >= _NSIG) return bad();
  if (pid == 0 || pid == getpid() || pid == -getpid()) return sig ? raise(sig) : 0;
  if (pid < 0) {
    errno = ESRCH;
    return -1;
  }
  int32_t error = __wasix_proc_signal(pid, sig);
  if (error) {
    errno = error;
    return -1;
  }
  return 0;
}

/* ITIMER_REAL on the runner's interval timer (proc_raise_interval: SIGALRM after a time, again every that time if
 * it repeats). Its one time is the first expiry's and the period's: a timer whose it_interval is neither 0 nor its
 * it_value gets it_value's period (wasix_32v1 has one). getitimer and alarm's answer are kept here. */
static int64_t timer_value, timer_period, timer_set;
#ifdef _REENTRANT
/* (with threads, under a lock of its own, held across the runner's calls; the thread's signals are held meanwhile, so
 * that a handler that runs at a call's return runs after, and can set the timer) */
static pthread_mutex_t timer_lock = PTHREAD_MUTEX_INITIALIZER;
static _Thread_local int timer_depth;
static _Thread_local sigset_t timer_was;
static void timer_hold(void) {
  if (timer_depth++) return;
  timer_was = blocked;
  sigfillset(&blocked);
  pthread_mutex_lock(&timer_lock);
}
static void timer_release(void) {
  if (--timer_depth) return;
  pthread_mutex_unlock(&timer_lock);
  blocked = timer_was;
  deliver_pending();
}
#define TIMER_HOLD() timer_hold()
#define TIMER_RELEASE() timer_release()
#else
#define TIMER_HOLD() (void)0
#define TIMER_RELEASE() (void)0
#endif

static int64_t now_ns(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (int64_t)t.tv_sec * 1000000000 + t.tv_nsec;
}
static int64_t tv_ns(const struct timeval *tv) { return (int64_t)tv->tv_sec * 1000000000 + (int64_t)tv->tv_usec * 1000; }
static void ns_tv(int64_t ns, struct timeval *tv) {
  /* (rounded up to the microsecond: a timer that has time left does not say 0) */
  int64_t us = (ns + 999) / 1000;
  tv->tv_sec = us / 1000000;
  tv->tv_usec = us % 1000000;
}

int getitimer(int which, struct itimerval *v) {
  if (which != ITIMER_REAL) return bad();
  TIMER_HOLD();
  int64_t left = 0;
  if (timer_value) {
    int64_t gone = now_ns() - timer_set;
    if (gone < timer_value) left = timer_value - gone;
    else if (timer_period) left = timer_period - (gone - timer_value) % timer_period;
    else timer_value = 0;
  }
  ns_tv(left, &v->it_value);
  ns_tv(timer_value ? timer_period : 0, &v->it_interval);
  TIMER_RELEASE();
  return 0;
}

int setitimer(int which, const struct itimerval *restrict v, struct itimerval *restrict old) {
  if (which != ITIMER_REAL) return bad();
  if (v->it_value.tv_sec < 0 || v->it_value.tv_usec < 0 || v->it_value.tv_usec >= 1000000 ||
      v->it_interval.tv_sec < 0 || v->it_interval.tv_usec < 0 || v->it_interval.tv_usec >= 1000000)
    return bad();
  TIMER_HOLD();
  if (old) getitimer(which, old);
  int64_t value = tv_ns(&v->it_value), interval = tv_ns(&v->it_interval);
  int32_t error = __wasix_proc_raise_interval(SIGALRM, value, value && interval);
  if (error) {
    TIMER_RELEASE();
    errno = error;
    return -1;
  }
  timer_value = value;
  timer_period = value && interval ? value : 0;
  timer_set = now_ns();
  TIMER_RELEASE();
  return 0;
}

unsigned alarm(unsigned seconds) {
  struct itimerval v, old;
  memset(&v, 0, sizeof v);
  v.it_value.tv_sec = seconds;
  if (setitimer(ITIMER_REAL, &v, &old)) return 0;
  return (unsigned)(old.it_value.tv_sec + !!old.it_value.tv_usec);
}
