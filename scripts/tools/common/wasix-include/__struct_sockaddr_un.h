/* wasi-libc's struct sockaddr_un with the path its wasip1 target leaves out (it has no UNIX-domain sockets): musl's
 * sun_path, for wasix-lite's AF_UNIX (webpod-wasix-sock.c). */
#ifndef __wasilibc___struct_sockaddr_un_h
#define __wasilibc___struct_sockaddr_un_h

#include <__typedef_sa_family_t.h>

struct sockaddr_un {
  __attribute__((aligned(__BIGGEST_ALIGNMENT__))) sa_family_t sun_family;
  char sun_path[108];
};

#endif
