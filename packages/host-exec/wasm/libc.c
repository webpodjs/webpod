// The few libc functions zlib's inflate, brotli and zstd need, for wasm32 without a libc (scripts/wasm-codecs.mjs). The allocator keeps freed
// blocks by size: an inflate stream allocates the same two sizes (state, window) every time.
#include <stddef.h>
#include <stdint.h>

extern unsigned char __heap_base;
static uintptr_t brk = (uintptr_t)&__heap_base;
typedef struct block { struct block *next; size_t size; } block;
static block *freed = 0;

void *malloc(size_t n) {
  n = (n + 15) & ~(size_t)15;
  for (block **p = &freed; *p; p = &(*p)->next)
    if ((*p)->size == n) { block *b = *p; *p = b->next; return (char *)b + 16; }
  uintptr_t at = (brk + 15) & ~(uintptr_t)15, end = at + 16 + n;
  size_t have = __builtin_wasm_memory_size(0) * 65536;
  if (end > have && __builtin_wasm_memory_grow(0, (end - have + 65535) / 65536) == (size_t)-1) return 0;
  brk = end;
  ((block *)at)->size = n;
  return (char *)at + 16;
}
void free(void *p) { if (!p) return; block *b = (block *)((char *)p - 16); b->next = freed; freed = b; }
void *calloc(size_t k, size_t n) { size_t t = k * n; unsigned char *p = malloc(t); if (p) __builtin_memset(p, 0, t); return p; }
void *memcpy(void *d, const void *s, size_t n) { unsigned char *a = d; const unsigned char *b = s; while (n--) *a++ = *b++; return d; }
void *memset(void *d, int c, size_t n) { unsigned char *a = d; while (n--) *a++ = (unsigned char)c; return d; }
void *memmove(void *d, const void *s, size_t n) { unsigned char *a = d; const unsigned char *b = s; if (a < b) while (n--) *a++ = *b++; else { a += n; b += n; while (n--) *--a = *--b; } return d; }
_Noreturn void exit(int code) { (void)code; __builtin_trap(); }
int memcmp(const void *x, const void *y, size_t n) { const unsigned char *a = x, *b = y; for (; n; n--, a++, b++) if (*a != *b) return *a - *b; return 0; }
size_t strlen(const char *s) { const char *e = s; while (*e) e++; return e - s; }

// zutil.c's part that inflate uses (zutil.c itself pulls in gzip file I/O).
void *zcalloc(void *opaque, unsigned items, unsigned size) { (void)opaque; return malloc((size_t)items * size); }
void zcfree(void *opaque, void *ptr) { (void)opaque; free(ptr); }
const char *const z_errmsg[10] = { "need dictionary", "stream end", "", "file error", "stream error", "data error", "insufficient memory", "buffer error", "incompatible version", "" };
