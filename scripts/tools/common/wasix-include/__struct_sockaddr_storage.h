/* wasi-libc's struct sockaddr_storage at Linux's size (128 bytes), so that it holds a struct sockaddr_un with its path
 * (__struct_sockaddr_un.h here); wasi-libc's is 48 bytes. */
#ifndef __wasilibc___struct_sockaddr_storage_h
#define __wasilibc___struct_sockaddr_storage_h

#include <__typedef_sa_family_t.h>

struct sockaddr_storage {
  __attribute__((aligned(__BIGGEST_ALIGNMENT__))) sa_family_t ss_family;
  char __ss_data[128 - sizeof(sa_family_t)];
};

#endif
