/* webpod-wasix (WEBPOD_WASIX_CFLAGS): <sys/wait.h>, which wasi-libc's wasip1 target has not got: waitpid and wait on
 * wasix-lite's proc_join (webpod-wasix-spawn.c), musl's status macros (MIT, Copyright © 2005-2020 Rich Felker, et al.:
 * wasix-org/wasix-libc 2025b44a's libc-top-half/musl/include/sys/wait.h, without waitid, wait3 and wait4). */
#ifndef _SYS_WAIT_H
#define _SYS_WAIT_H
#ifdef __cplusplus
extern "C" {
#endif

#include <features.h>

#define __NEED_pid_t
#include <bits/alltypes.h>

pid_t wait(int *);
pid_t waitpid(pid_t, int *, int);

#define WNOHANG    1
#define WUNTRACED  2

#define WSTOPPED   2
#define WEXITED    4
#define WCONTINUED 8
#define WNOWAIT    0x1000000

#define WEXITSTATUS(s) (((s) & 0xff00) >> 8)
#define WTERMSIG(s) ((s) & 0x7f)
#define WSTOPSIG(s) WEXITSTATUS(s)
#define WCOREDUMP(s) ((s) & 0x80)
#define WIFEXITED(s) (!WTERMSIG(s))
#define WIFSTOPPED(s) ((short)((((s)&0xffff)*0x10001)>>8) > 0x7f00)
#define WIFSIGNALED(s) (((s)&0xffff)-1U < 0xffu)
#define WIFCONTINUED(s) ((s) == 0xffff)

#ifdef __cplusplus
}
#endif
#endif
