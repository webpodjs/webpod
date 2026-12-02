#include <stddef.h>
#define EXIT_FAILURE 1
void *malloc(size_t);
void *calloc(size_t, size_t);
void free(void *);
_Noreturn void exit(int);
