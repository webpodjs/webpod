/* What wasi-libc lacks that scripts/tools' programs call: the answer of a system that cannot do it, never a pretended
 * success (a script must see that its command did not run). */
#include <errno.h>
#include <stdlib.h>

/* WASI p1 has no processes, so no command processor: system(NULL) says so, and a command fails. */
int system(const char *command) {
  if (!command) return 0;
  errno = ENOSYS;
  return -1;
}
