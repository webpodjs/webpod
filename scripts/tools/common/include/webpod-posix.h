/* The declarations of common/webpod-posix.c: what wasi-libc's headers leave out because WASI preview 1 cannot do it
 * (identities, process creation, signals, temporary files). A tool's build that calls these force-includes this header
 * and adds common/include to its include path (WEBPOD_POSIX_CFLAGS, common/toolchain.sh); the answers are those of a
 * single-user system without processes. */
#ifndef WEBPOD_POSIX_H
#define WEBPOD_POSIX_H
#include <sys/types.h>
#include <sys/time.h>
#include <signal.h>

/* One user: root (uid 0, gid 0), as the pod's processes run. */
uid_t getuid(void);
uid_t geteuid(void);
gid_t getgid(void);
gid_t getegid(void);
pid_t getppid(void);
/* Its own process group; no terminal, so no foreground group (tcgetpgrp: ENOTTY). */
pid_t getpgid(pid_t);
pid_t getpgrp(void);
pid_t tcgetpgrp(int);

/* No mode bits in WASI p1: the conventional mask. */
mode_t umask(mode_t);

/* Temporary files: O_EXCL with random names (wasi-libc has open, not these). */
int mkstemp(char *);
int mkostemp(char *, int);
char *mkdtemp(char *);

/* No processes: these fail (ENOSYS; waitpid: ECHILD). */
pid_t fork(void);
int execv(const char *, char *const[]);
int execvp(const char *, char *const[]);
int execve(const char *, char *const[], char *const[]);
int execl(const char *, const char *, ...);
int execlp(const char *, const char *, ...);
int kill(pid_t, int);

/* Signals: only the program's own (raise, wasi-libc's emulation); sigaction sets the handler signal() would. */
#ifndef SA_RESTART
#define SA_NOCLDSTOP 1
#define SA_NOCLDWAIT 2
#define SA_SIGINFO 4
#define SA_ONSTACK 0x08000000
#define SA_RESTART 0x10000000
#define SA_NODEFER 0x40000000
#define SA_RESETHAND 0x80000000
struct sigaction { void (*sa_handler)(int); sigset_t sa_mask; int sa_flags; };
#endif
#ifndef SIG_UNBLOCK
#define SIG_BLOCK 0
#define SIG_UNBLOCK 1
#define SIG_SETMASK 2
#endif
int sigaction(int, const struct sigaction *__restrict, struct sigaction *__restrict);
int sigprocmask(int, const sigset_t *__restrict, sigset_t *__restrict);
int sigemptyset(sigset_t *);
int sigfillset(sigset_t *);
int sigaddset(sigset_t *, int);
int sigdelset(sigset_t *, int);
int sigismember(const sigset_t *, int);

/* No timers: setitimer fails (ENOSYS); alarm, which cannot fail, schedules nothing. */
unsigned alarm(unsigned);
#ifndef ITIMER_REAL
#define ITIMER_REAL 0
#define ITIMER_VIRTUAL 1
#define ITIMER_PROF 2
struct itimerval { struct timeval it_interval, it_value; };
#endif
int setitimer(int, const struct itimerval *__restrict, struct itimerval *__restrict);

/* wasi-libc's chdir keeps the path as given ("/a/b/.." stays so) and getcwd returns it: webpod_chdir changes to its
 * real path, so getcwd is the canonical absolute path POSIX says it is (git computes its prefix from it). */
int webpod_chdir(const char *);
#define chdir(path) webpod_chdir(path)

/* No terminal to prompt on: getpass fails (ENOTTY). */
char *getpass(const char *);
#endif
