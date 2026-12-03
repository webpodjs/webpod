/* The user database of common/webpod-posix.c: one user, root, with HOME as its home. */
#ifndef WEBPOD_PWD_H
#define WEBPOD_PWD_H
#include <sys/types.h>
struct passwd { char *pw_name; char *pw_passwd; uid_t pw_uid; gid_t pw_gid; char *pw_gecos; char *pw_dir; char *pw_shell; };
struct passwd *getpwuid(uid_t);
struct passwd *getpwnam(const char *);
#endif
