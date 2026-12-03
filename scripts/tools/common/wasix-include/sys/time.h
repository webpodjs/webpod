/* webpod-wasix (WEBPOD_WASIX_CFLAGS): wasi-libc's <sys/time.h> with the interval timer wasix-lite has (ITIMER_REAL:
 * proc_raise_interval's SIGALRM). */
#ifndef WEBPOD_WASIX_SYS_TIME_H
#define WEBPOD_WASIX_SYS_TIME_H
#include_next <sys/time.h>
#ifdef __cplusplus
extern "C" {
#endif
#ifndef ITIMER_REAL
#define ITIMER_REAL 0
#define ITIMER_VIRTUAL 1
#define ITIMER_PROF 2
struct itimerval {
	struct timeval it_interval;
	struct timeval it_value;
};
#endif
int getitimer(int, struct itimerval *);
int setitimer(int, const struct itimerval *__restrict, struct itimerval *__restrict);
#ifdef __cplusplus
}
#endif
#endif
