// The few libc functions zlib's inflate, brotli and zstd need, for wasm32 without a libc (scripts/wasm-codecs.mjs). The allocator keeps freed
// blocks by size class, a quarter of a power of two apart (a block is at most a quarter bigger than what was asked), and
// gives one of the class again for any size in it: a stream's buffers (brotli's and zstd's ring buffers, by the size of
// what they decode) are of many sizes, which a freed block of one size only took again (the memory grew with each
// stream).
#include <stddef.h>
#include <stdint.h>

extern unsigned char __heap_base;
static uintptr_t brk = (uintptr_t)&__heap_base;
typedef struct block { struct block *next; size_t size; } block;
static block *freed[128];

// n's class and its size (n a multiple of 16): 16 to 64 by 16, then (5..8) * 2^(k-2) for n in (2^k, 2^(k+1)].
static unsigned sizeClass(size_t n, size_t *size) {
  if (n <= 64) { *size = n; return (unsigned)(n / 16) - 1; }
  unsigned k = 31 - __builtin_clz((unsigned)(n - 1));
  size_t step = (size_t)1 << (k - 2), r = (n + step - 1) & ~(step - 1);
  *size = r;
  return 4 + (k - 6) * 4 + (unsigned)(r / step - 5);
}

void *malloc(size_t n) {
  // (past a GiB, sizeClass's rounding would wrap: no such block)
  if (n > ((size_t)1 << 30)) return 0;
  size_t size;
  unsigned c = sizeClass(n ? (n + 15) & ~(size_t)15 : 16, &size);
  if (freed[c]) { block *b = freed[c]; freed[c] = b->next; return (char *)b + 16; }
  uintptr_t at = (brk + 15) & ~(uintptr_t)15, end = at + 16 + size;
  size_t have = __builtin_wasm_memory_size(0) * 65536;
  if (end > have && __builtin_wasm_memory_grow(0, (end - have + 65535) / 65536) == (size_t)-1) return 0;
  brk = end;
  ((block *)at)->size = size;
  return (char *)at + 16;
}
void free(void *p) {
  if (!p) return;
  block *b = (block *)((char *)p - 16);
  size_t size;
  unsigned c = sizeClass(b->size, &size);
  b->next = freed[c]; freed[c] = b;
}
void *calloc(size_t k, size_t n) { size_t t; if (__builtin_mul_overflow(k, n, &t)) return 0; unsigned char *p = malloc(t); if (p) __builtin_memset(p, 0, t); return p; }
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
