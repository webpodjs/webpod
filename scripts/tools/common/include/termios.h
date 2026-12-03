/* Terminal attributes (common/webpod-posix.c): WASI p1 has no terminals, so tcgetattr and tcsetattr fail (ENOTTY). */
#ifndef WEBPOD_TERMIOS_H
#define WEBPOD_TERMIOS_H
typedef unsigned int tcflag_t;
typedef unsigned char cc_t;
typedef unsigned int speed_t;
#define NCCS 32
struct termios { tcflag_t c_iflag, c_oflag, c_cflag, c_lflag; cc_t c_line; cc_t c_cc[NCCS]; speed_t c_ispeed, c_ospeed; };
#define ISIG 0000001
#define ICANON 0000002
#define ECHO 0000010
#define VTIME 5
#define VMIN 6
#define TCSANOW 0
#define TCSADRAIN 1
#define TCSAFLUSH 2
int tcgetattr(int, struct termios *);
int tcsetattr(int, int, const struct termios *);
#endif
