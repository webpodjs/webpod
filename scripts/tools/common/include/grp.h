/* The group database of common/webpod-posix.c: empty (lookups find nothing). */
#ifndef WEBPOD_GRP_H
#define WEBPOD_GRP_H
#include <sys/types.h>
struct group { char *gr_name; char *gr_passwd; gid_t gr_gid; char **gr_mem; };
struct group *getgrgid(gid_t);
struct group *getgrnam(const char *);
#endif
