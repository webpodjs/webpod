/* Linked into every wasm32-wasip1 program of scripts/tools: WASI p1 has no working directory (wasi-libc starts in "/",
 * and relative paths resolve from there); the runner gives the process's as PWD, and this changes to it before main. */
#include <stdlib.h>
#include <unistd.h>

__attribute__((constructor)) static void webpod_init_cwd(void) {
  const char *pwd = getenv("PWD");
  if (pwd && *pwd == '/') chdir(pwd);
}
