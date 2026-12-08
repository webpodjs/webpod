// tprobe: a program of wasi-threads alone (wasm32-wasip1-threads with wasi-sdk's pthreads: it imports env.memory,
// wasi_snapshot_preview1 and wasi.thread-spawn, and no wasix_32v1), as a Rust or C program built for that target is
// (ruff's and ty's servers: std's threads). Each subcommand prints what it did; the native build (cc -pthread) prints
// the same.
#include <errno.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

static void *square(void *arg) { long n = (long)arg; return (void *)(n * n); }

static int create(void) {
  pthread_t t[8];
  long sum = 0;
  int created = 0;
  for (long i = 0; i < 8; i++) created += pthread_create(&t[i], NULL, square, (void *)(i + 1)) == 0;
  for (int i = 0; i < 8; i++) { void *r; pthread_join(t[i], &r); sum += (long)r; }
  printf("8 threads: created %d, the sum of their squares %ld\n", created, sum);
  return 0;
}

static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
static long locked;
static atomic_long atomic;
static void *count(void *arg) {
  for (int i = 0; i < 20000; i++) {
    pthread_mutex_lock(&mu);
    locked++;
    pthread_mutex_unlock(&mu);
    atomic_fetch_add(&atomic, 1);
  }
  return arg;
}
static int mutex(void) {
  pthread_t t[4];
  for (int i = 0; i < 4; i++) pthread_create(&t[i], NULL, count, NULL);
  for (int i = 0; i < 4; i++) pthread_join(t[i], NULL);
  printf("4 threads, 20000 each: under the mutex %ld, atomic %ld\n", locked, atomic_load(&atomic));
  return 0;
}

// A queue of 4 slots between a producer (this thread) and 2 consumers.
static pthread_cond_t not_empty = PTHREAD_COND_INITIALIZER, not_full = PTHREAD_COND_INITIALIZER;
static int slots[4], head, tail, used, done;
static long taken, total;
static void *consume(void *arg) {
  for (;;) {
    pthread_mutex_lock(&mu);
    while (!used && !done) pthread_cond_wait(&not_empty, &mu);
    if (!used && done) { pthread_mutex_unlock(&mu); return arg; }
    int v = slots[head];
    head = (head + 1) % 4; used--; taken++; total += v;
    pthread_cond_signal(&not_full);
    pthread_mutex_unlock(&mu);
  }
}
static int cond(void) {
  pthread_t c[2];
  for (int i = 0; i < 2; i++) pthread_create(&c[i], NULL, consume, NULL);
  for (int v = 1; v <= 2000; v++) {
    pthread_mutex_lock(&mu);
    while (used == 4) pthread_cond_wait(&not_full, &mu);
    slots[tail] = v; tail = (tail + 1) % 4; used++;
    pthread_cond_signal(&not_empty);
    pthread_mutex_unlock(&mu);
  }
  pthread_mutex_lock(&mu);
  done = 1;
  pthread_cond_broadcast(&not_empty);
  pthread_mutex_unlock(&mu);
  for (int i = 0; i < 2; i++) pthread_join(c[i], NULL);
  printf("2000 through 4 slots to 2 consumers: %ld taken, their sum %ld\n", taken, total);
  return 0;
}

static _Thread_local int tls = 7;
static void *own(void *arg) { int first = tls; tls = (int)(long)arg; return (void *)(long)(first == 7 && tls == (int)(long)arg); }
static int local(void) {
  pthread_t t[3];
  long ok = 0;
  for (long i = 0; i < 3; i++) pthread_create(&t[i], NULL, own, (void *)(100 + i));
  for (int i = 0; i < 3; i++) { void *r; pthread_join(t[i], &r); ok += (long)r; }
  printf("_Thread_local in 3 threads: each its own %ld of 3; the main thread's %d\n", ok, tls);
  return 0;
}

// A thread's output and files: it writes a line to stdout and a file the main thread reads after the join.
static void *io(void *arg) {
  printf("a line from a thread\n");
  fflush(stdout);
  FILE *f = fopen((const char *)arg, "w");
  if (!f) return (void *)1;
  fputs("written by a thread\n", f);
  fclose(f);
  return NULL;
}
static int files(const char *path) {
  pthread_t t;
  void *r;
  pthread_create(&t, NULL, io, (void *)path);
  pthread_join(t, &r);
  char buf[64] = {0};
  FILE *f = fopen(path, "r");
  size_t n = f ? fread(buf, 1, sizeof buf - 1, f) : 0;
  if (f) fclose(f);
  printf("the thread's file: %s (%zu bytes), its result %ld\n", strtok(buf, "\n"), n, (long)r);
  return 0;
}

// Sleeping threads: the main thread goes on meanwhile.
static atomic_int asleep;
static void *nap(void *arg) {
  struct timespec ts = {0, 200 * 1000000};
  atomic_store(&asleep, 1);
  nanosleep(&ts, NULL);
  atomic_store(&asleep, 0);
  return arg;
}
static int sleeping(void) {
  pthread_t t;
  pthread_create(&t, NULL, nap, NULL);
  while (!atomic_load(&asleep)) sched_yield();
  int steps = 0;
  while (steps < 5 && atomic_load(&asleep)) { steps++; struct timespec ts = {0, 10 * 1000000}; nanosleep(&ts, NULL); }
  pthread_join(t, NULL);
  printf("while a thread sleeps 200 ms: the main thread's 5 steps of 10 ms ran %d\n", steps == 5);
  return 0;
}

// The process ends with exit() in a thread while the main thread waits in a join.
static void *quit(void *arg) { printf("exit 3 from a thread\n"); fflush(stdout); exit(3); return arg; }
static int threadExit(void) {
  pthread_t t;
  pthread_create(&t, NULL, quit, NULL);
  pthread_join(t, NULL);
  printf("not reached\n");
  return 0;
}

int main(int argc, char **argv) {
  const char *s = argc > 1 ? argv[1] : "";
  if (!strcmp(s, "create")) return create();
  if (!strcmp(s, "mutex")) return mutex();
  if (!strcmp(s, "cond")) return cond();
  if (!strcmp(s, "tls")) return local();
  if (!strcmp(s, "files")) return files(argc > 2 ? argv[2] : "tprobe.out");
  if (!strcmp(s, "sleep")) return sleeping();
  if (!strcmp(s, "exit")) return threadExit();
  fprintf(stderr, "usage: tprobe create|mutex|cond|tls|files <path>|sleep|exit\n");
  return 2;
}
