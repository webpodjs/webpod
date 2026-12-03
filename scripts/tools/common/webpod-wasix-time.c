/* webpod-wasix: sleeping on wasix-lite (common/webpod-wasix.h): clock_nanosleep as wasi-libc's wasip1 one (wasi-sdk
 * 34's cloudlibc time/clock_nanosleep.c, BSD-2-Clause, Copyright (c) 2015-2016 Nuxi, https://nuxi.nl/), replacing that
 * member (nanosleep and usleep call it) and sleep's, but a signal that interrupts the sleep (the runner's poll_oneoff
 * answers EINTR) is EINTR, with the time left of a relative sleep (wasi-libc answered ENOTSUP to any error); sleep says
 * the seconds left. */
#include <errno.h>
#include <stdint.h>
#include <time.h>
#include <unistd.h>
#include <wasi/api.h>

/* wasi-libc's clockid_t: a pointer to its clock (struct __clockid { __wasi_clockid_t id; }) */
struct __clockid {
  __wasi_clockid_t id;
};

static int timestamp_of(const struct timespec *t, __wasi_timestamp_t *ts) {
  if (t->tv_nsec < 0 || t->tv_nsec >= 1000000000) return 0;
  if (t->tv_sec < 0) *ts = 0;
  else if ((uint64_t)t->tv_sec > (UINT64_MAX - (uint64_t)t->tv_nsec) / 1000000000) *ts = UINT64_MAX;
  else *ts = (uint64_t)t->tv_sec * 1000000000 + (uint64_t)t->tv_nsec;
  return 1;
}

int clock_nanosleep(clockid_t clock_id, int flags, const struct timespec *rqtp, struct timespec *rmtp) {
  if ((flags & ~TIMER_ABSTIME) != 0) return EINVAL;
  __wasi_subscription_t sub = {
      .u.tag = __WASI_EVENTTYPE_CLOCK,
      .u.u.clock.id = clock_id->id,
      .u.u.clock.flags = flags,
  };
  if (!timestamp_of(rqtp, &sub.u.u.clock.timeout)) return EINVAL;
  __wasi_timestamp_t start = 0;
  int relative = !(flags & TIMER_ABSTIME);
  if (relative && rmtp && __wasi_clock_time_get(__WASI_CLOCKID_MONOTONIC, 1, &start) != 0) start = 0;
  size_t nevents;
  __wasi_event_t ev;
  __wasi_errno_t error = __wasi_poll_oneoff(&sub, &ev, 1, &nevents);
  if (error == __WASI_ERRNO_INTR) {
    if (relative && rmtp) {
      __wasi_timestamp_t now = start;
      (void)__wasi_clock_time_get(__WASI_CLOCKID_MONOTONIC, 1, &now);
      __wasi_timestamp_t gone = now - start, left = gone < sub.u.u.clock.timeout ? sub.u.u.clock.timeout - gone : 0;
      rmtp->tv_sec = (time_t)(left / 1000000000);
      rmtp->tv_nsec = (long)(left % 1000000000);
    }
    return EINTR;
  }
  return error == 0 && ev.error == 0 ? 0 : ENOTSUP;
}
__attribute__((__weak__, __alias__("clock_nanosleep"))) int __clock_nanosleep(clockid_t, int, const struct timespec *, struct timespec *);

unsigned int sleep(unsigned int seconds) {
  struct timespec ts = {.tv_sec = seconds, .tv_nsec = 0}, left = {0, 0};
  int error = clock_nanosleep(CLOCK_REALTIME, 0, &ts, &left);
  if (error == EINTR) return (unsigned)left.tv_sec + (left.tv_nsec > 0);
  return error ? seconds : 0;
}
