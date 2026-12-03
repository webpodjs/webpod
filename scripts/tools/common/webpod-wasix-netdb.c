/* webpod-wasix: getaddrinfo, freeaddrinfo, gai_strerror and getnameinfo on wasix-lite's resolve (common/webpod-wasix.h,
 * docs/design/wasix-lite.md §2.3), which wasi-libc's wasip1 target lacks (and its <netdb.h>: common/wasix-include).
 * musl's (wasix-libc 2025b44a, libc-top-half/musl/src/network: getaddrinfo.c, lookup_name.c, lookup_serv.c,
 * lookup_ipliteral.c, getnameinfo.c, gai_strerror.c; musl's license, MIT, Copyright © 2005-2020 Rich Felker, et al.),
 * as the guest's (Alpine's) programs have them, with these differences:
 * - a name that is not numeric and not in /etc/hosts is the runner's resolve (the net Worker's lookup, as node's
 *   dns.lookup: the guest's fake IPs, the relay's DNS) in place of musl's DNS client and resolv.conf;
 * - no RFC 3484 sort of the addresses (musl's connects a UDP socket for each): the runner's order;
 * - AI_ADDRCONFIG takes both families as configured (musl's probes each with a UDP socket);
 * - getnameinfo's name of an address is /etc/hosts' or the loopback's (localhost), else the number: no DNS PTR;
 * - each struct addrinfo a block of its own, freed in a list from the one given (as glibc's freeaddrinfo);
 * - the legacy functions, for what still calls them (OpenSSL's BIO_lookup's fallback, CPython's socket module):
 *   gethostbyname is getaddrinfo's IPv4 addresses, gethostbyaddr getnameinfo's name (NI_NAMEREQD), their error h_errno
 *   as musl's (HOST_NOT_FOUND, TRY_AGAIN, NO_RECOVERY); getservbyname and getservbyport /etc/services' (a numeric
 *   name is none, as musl's), getprotobyname and getprotobynumber musl's table. Their answer is in one buffer of the
 *   process's, as musl's (with threads too: the functions need not be thread-safe); h_errno is a thread's. */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <limits.h>
#include <netdb.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include "webpod-wasix.h"

#define MAXADDRS 48
#define MAXSERVS 2

struct address {
  int family;
  unsigned scopeid;
  uint8_t addr[16];
};

struct service {
  uint16_t port;
  unsigned char proto, socktype;
};

static int is_valid_hostname(const char *host) {
  const unsigned char *s;
  if (strnlen(host, 255) - 1 >= 254 || mbstowcs(0, host, 0) == (size_t)-1) return 0;
  for (s = (const void *)host; *s >= 0x80 || *s == '.' || *s == '-' || isalnum(*s); s++);
  return !*s;
}

static int lookup_ipliteral(struct address *buf, const char *name, int family) {
  struct in_addr a4;
  struct in6_addr a6;
  if (inet_aton(name, &a4) > 0) {
    if (family == AF_INET6) return EAI_NONAME; /* wrong family */
    memcpy(buf->addr, &a4, sizeof a4);
    buf->family = AF_INET;
    buf->scopeid = 0;
    return 1;
  }
  char tmp[64], *z;
  const char *p = strchr(name, '%');
  unsigned long long scopeid = 0;
  if (p && p - name < 64) {
    memcpy(tmp, name, p - name);
    tmp[p - name] = 0;
    name = tmp;
  }
  if (inet_pton(AF_INET6, name, &a6) <= 0) return 0;
  if (family == AF_INET) return EAI_NONAME; /* wrong family */
  memcpy(buf->addr, &a6, sizeof a6);
  buf->family = AF_INET6;
  if (p) {
    if (isdigit((unsigned char)*++p)) scopeid = strtoull(p, &z, 10);
    else z = (char *)p - 1;
    /* (an interface's name: there is none here, so none is known) */
    if (*z) return EAI_NONAME;
    if (scopeid > UINT_MAX) return EAI_NONAME;
  }
  buf->scopeid = scopeid;
  return 1;
}

static int name_from_null(struct address buf[static 2], const char *name, int family, int flags) {
  int cnt = 0;
  if (name) return 0;
  if (flags & AI_PASSIVE) {
    if (family != AF_INET6) buf[cnt++] = (struct address){.family = AF_INET};
    if (family != AF_INET) buf[cnt++] = (struct address){.family = AF_INET6};
  } else {
    if (family != AF_INET6) buf[cnt++] = (struct address){.family = AF_INET, .addr = {127, 0, 0, 1}};
    if (family != AF_INET) buf[cnt++] = (struct address){.family = AF_INET6, .addr = {[15] = 1}};
  }
  return cnt;
}

static int name_from_hosts(struct address buf[static MAXADDRS], char canon[static 256], const char *name, int family) {
  char line[512];
  size_t l = strlen(name);
  int cnt = 0, badfam = 0, have_canon = 0;
  FILE *f = fopen("/etc/hosts", "r");
  if (!f) switch (errno) {
      case ENOENT:
      case ENOTDIR:
      case EACCES:
        return 0;
      default:
        return EAI_SYSTEM;
    }
  while (fgets(line, sizeof line, f) && cnt < MAXADDRS) {
    char *p, *z;
    if ((p = strchr(line, '#'))) *p++ = '\n', *p = 0;
    for (p = line + 1; (p = strstr(p, name)) && (!isspace((unsigned char)p[-1]) || !isspace((unsigned char)p[l])); p++);
    if (!p) continue;
    /* the address */
    for (p = line; *p && !isspace((unsigned char)*p); p++);
    *p++ = 0;
    switch (lookup_ipliteral(buf + cnt, line, family)) {
      case 1:
        cnt++;
        break;
      case 0:
        continue;
      default:
        badfam = EAI_NODATA;
        break;
    }
    if (have_canon) continue;
    /* its first name, the canonical one */
    for (; *p && isspace((unsigned char)*p); p++);
    for (z = p; *z && !isspace((unsigned char)*z); z++);
    *z = 0;
    if (is_valid_hostname(p)) {
      have_canon = 1;
      memcpy(canon, p, z - p + 1);
    }
  }
  fclose(f);
  return cnt ? cnt : badfam;
}

/* The runner's resolve: ENOENT is no such name, EAGAIN a failure for now; addresses of another family alone, no data. */
static int name_from_resolve(struct address buf[static MAXADDRS], const char *name, int family) {
  if (!is_valid_hostname(name)) return EAI_NONAME;
  wasix_addr_ip_t a[MAXADDRS];
  int32_t n = 0;
  int32_t error = __wasix_resolve((int32_t)(intptr_t)name, (int32_t)strlen(name), 0, (int32_t)(intptr_t)a, MAXADDRS,
                                  (int32_t)(intptr_t)&n);
  if (error) {
    errno = error;
    return error == ENOENT ? EAI_NONAME : error == EAGAIN ? EAI_AGAIN : EAI_FAIL;
  }
  int cnt = 0, other = 0;
  for (int i = 0; i < n && i < MAXADDRS; i++) {
    int af = a[i].tag == WASIX_AF_INET4 ? AF_INET : a[i].tag == WASIX_AF_INET6 ? AF_INET6 : 0;
    if (!af) continue;
    if (family != AF_UNSPEC && family != af) {
      other = 1;
      continue;
    }
    buf[cnt] = (struct address){.family = af};
    memcpy(buf[cnt].addr, a[i].addr, af == AF_INET ? 4 : 16);
    cnt++;
  }
  return cnt ? cnt : other ? EAI_NODATA : EAI_NONAME;
}

static int lookup_name(struct address buf[static MAXADDRS], char canon[static 256], const char *name, int family, int flags) {
  int cnt = 0, i, j;
  *canon = 0;
  if (name) {
    /* not empty, and short enough for the buffers */
    size_t l = strnlen(name, 255);
    if (l - 1 >= 254) return EAI_NONAME;
    memcpy(canon, name, l + 1);
  }
  /* v6 with v4-mapped ones is a lookup of either family, its results then filtered */
  if (flags & AI_V4MAPPED) {
    if (family == AF_INET6) family = AF_UNSPEC;
    else flags -= AI_V4MAPPED;
  }
  cnt = name_from_null(buf, name, family, flags);
  if (!cnt) cnt = lookup_ipliteral(buf, name, family);
  if (!cnt && !(flags & AI_NUMERICHOST)) {
    cnt = name_from_hosts(buf, canon, name, family);
    if (!cnt) cnt = name_from_resolve(buf, name, family);
  }
  if (cnt <= 0) return cnt ? cnt : EAI_NONAME;
  if (flags & AI_V4MAPPED) {
    if (!(flags & AI_ALL)) {
      /* with v6 results, no v4 ones */
      for (i = 0; i < cnt && buf[i].family != AF_INET6; i++);
      if (i < cnt) {
        for (j = 0; i < cnt; i++)
          if (buf[i].family == AF_INET6) buf[j++] = buf[i];
        cnt = i = j;
      }
    }
    for (i = 0; i < cnt; i++) {
      if (buf[i].family != AF_INET) continue;
      memcpy(buf[i].addr + 12, buf[i].addr, 4);
      memcpy(buf[i].addr, "\0\0\0\0\0\0\0\0\0\0\xff\xff", 12);
      buf[i].family = AF_INET6;
    }
  }
  return cnt;
}

static int lookup_serv(struct service buf[static MAXSERVS], const char *name, int proto, int socktype, int flags) {
  char line[128];
  int cnt = 0;
  char *p, *z = "";
  unsigned long port = 0;
  switch (socktype) {
    case SOCK_STREAM:
      switch (proto) {
        case 0:
          proto = IPPROTO_TCP;
        case IPPROTO_TCP:
          break;
        default:
          return EAI_SERVICE;
      }
      break;
    case SOCK_DGRAM:
      switch (proto) {
        case 0:
          proto = IPPROTO_UDP;
        case IPPROTO_UDP:
          break;
        default:
          return EAI_SERVICE;
      }
    case 0:
      break;
    default:
      if (name) return EAI_SERVICE;
      buf[0].port = 0;
      buf[0].proto = proto;
      buf[0].socktype = socktype;
      return 1;
  }
  if (name) {
    if (!*name) return EAI_SERVICE;
    port = strtoul(name, &z, 10);
  }
  if (!*z) {
    if (port > 65535) return EAI_SERVICE;
    if (proto != IPPROTO_UDP) buf[cnt].port = port, buf[cnt].socktype = SOCK_STREAM, buf[cnt++].proto = IPPROTO_TCP;
    if (proto != IPPROTO_TCP) buf[cnt].port = port, buf[cnt].socktype = SOCK_DGRAM, buf[cnt++].proto = IPPROTO_UDP;
    return cnt;
  }
  if (flags & AI_NUMERICSERV) return EAI_NONAME;
  size_t l = strlen(name);
  FILE *f = fopen("/etc/services", "r");
  if (!f) switch (errno) {
      case ENOENT:
      case ENOTDIR:
      case EACCES:
        return EAI_SERVICE;
      default:
        return EAI_SYSTEM;
    }
  while (fgets(line, sizeof line, f) && cnt < MAXSERVS) {
    if ((p = strchr(line, '#'))) *p++ = '\n', *p = 0;
    /* the service's name */
    for (p = line; (p = strstr(p, name)); p++) {
      if (p > line && !isspace((unsigned char)p[-1])) continue;
      if (p[l] && !isspace((unsigned char)p[l])) continue;
      break;
    }
    if (!p) continue;
    /* past the canonical name at the line's start */
    for (p = line; *p && !isspace((unsigned char)*p); p++);
    port = strtoul(p, &z, 10);
    if (port > 65535 || z == p) continue;
    if (!strncmp(z, "/udp", 4)) {
      if (proto == IPPROTO_TCP) continue;
      buf[cnt].port = port, buf[cnt].socktype = SOCK_DGRAM, buf[cnt++].proto = IPPROTO_UDP;
    }
    if (!strncmp(z, "/tcp", 4)) {
      if (proto == IPPROTO_UDP) continue;
      buf[cnt].port = port, buf[cnt].socktype = SOCK_STREAM, buf[cnt++].proto = IPPROTO_TCP;
    }
  }
  fclose(f);
  return cnt > 0 ? cnt : EAI_SERVICE;
}

/* A struct addrinfo with its address (and the list's canonical name, in the first one's block). */
struct node {
  struct addrinfo ai;
  union {
    struct sockaddr_in sin;
    struct sockaddr_in6 sin6;
  } sa;
  char canon[];
};

int getaddrinfo(const char *__restrict host, const char *__restrict serv, const struct addrinfo *__restrict hint,
                struct addrinfo **__restrict res) {
  struct service ports[MAXSERVS];
  struct address addrs[MAXADDRS];
  char canon[256];
  int nservs, naddrs, i, j;
  int family = AF_UNSPEC, flags = 0, proto = 0, socktype = 0;
  if (!host && !serv) return EAI_NONAME;
  if (hint) {
    family = hint->ai_family;
    flags = hint->ai_flags;
    proto = hint->ai_protocol;
    socktype = hint->ai_socktype;
    const int mask = AI_PASSIVE | AI_CANONNAME | AI_NUMERICHOST | AI_V4MAPPED | AI_ALL | AI_ADDRCONFIG | AI_NUMERICSERV;
    if ((flags & mask) != flags) return EAI_BADFLAGS;
    switch (family) {
      case AF_INET:
      case AF_INET6:
      case AF_UNSPEC:
        break;
      default:
        return EAI_FAMILY;
    }
  }
  nservs = lookup_serv(ports, serv, proto, socktype, flags);
  if (nservs < 0) return nservs;
  naddrs = lookup_name(addrs, canon, host, family, flags);
  if (naddrs < 0) return naddrs;
  size_t canon_len = flags & AI_CANONNAME ? strlen(canon) : 0;
  struct addrinfo *head = NULL, **next = &head;
  for (i = 0; i < naddrs; i++)
    for (j = 0; j < nservs; j++) {
      struct node *n = calloc(1, sizeof *n + (head ? 0 : canon_len + 1));
      if (!n) {
        freeaddrinfo(head);
        return EAI_MEMORY;
      }
      n->ai = (struct addrinfo){
          .ai_family = addrs[i].family,
          .ai_socktype = ports[j].socktype,
          .ai_protocol = ports[j].proto,
          .ai_addrlen = addrs[i].family == AF_INET ? sizeof(struct sockaddr_in) : sizeof(struct sockaddr_in6),
          .ai_addr = (void *)&n->sa,
      };
      if (!head && canon_len) n->ai.ai_canonname = memcpy(n->canon, canon, canon_len + 1);
      if (addrs[i].family == AF_INET) {
        n->sa.sin.sin_family = AF_INET;
        n->sa.sin.sin_port = htons(ports[j].port);
        memcpy(&n->sa.sin.sin_addr, addrs[i].addr, 4);
      } else {
        n->sa.sin6.sin6_family = AF_INET6;
        n->sa.sin6.sin6_port = htons(ports[j].port);
        n->sa.sin6.sin6_scope_id = addrs[i].scopeid;
        memcpy(&n->sa.sin6.sin6_addr, addrs[i].addr, 16);
      }
      *next = &n->ai;
      next = &n->ai.ai_next;
    }
  *res = head;
  return 0;
}

void freeaddrinfo(struct addrinfo *p) {
  while (p) {
    struct addrinfo *n = p->ai_next;
    free(p);
    p = n;
  }
}

const char *gai_strerror(int ecode) {
  switch (ecode) {
    case EAI_BADFLAGS: return "Invalid flags";
    case EAI_NONAME: return "Name does not resolve";
    case EAI_AGAIN: return "Try again";
    case EAI_FAIL: return "Non-recoverable error";
    case EAI_FAMILY: return "Unrecognized address family or invalid length";
    case EAI_SOCKTYPE: return "Unrecognized socket type";
    case EAI_SERVICE: return "Unrecognized service";
    case EAI_MEMORY: return "Out of memory";
    case EAI_SYSTEM: return "System error";
    case EAI_OVERFLOW: return "Overflow";
    default: return "Unknown error";
  }
}

static char *itoa(char *p, unsigned x) {
  p += 3 * sizeof(int);
  *--p = 0;
  do {
    *--p = '0' + x % 10;
    x /= 10;
  } while (x);
  return p;
}

static void reverse_hosts(char *buf, const unsigned char *a, unsigned scopeid, int family) {
  char line[512], *p, *z;
  unsigned char atmp[16];
  struct address iplit;
  FILE *f = fopen("/etc/hosts", "r");
  if (!f) return;
  if (family == AF_INET) {
    memcpy(atmp + 12, a, 4);
    memcpy(atmp, "\0\0\0\0\0\0\0\0\0\0\xff\xff", 12);
    a = atmp;
  }
  while (fgets(line, sizeof line, f)) {
    if ((p = strchr(line, '#'))) *p++ = '\n', *p = 0;
    for (p = line; *p && !isspace((unsigned char)*p); p++);
    *p++ = 0;
    if (lookup_ipliteral(&iplit, line, AF_UNSPEC) <= 0) continue;
    if (iplit.family == AF_INET) {
      memcpy(iplit.addr + 12, iplit.addr, 4);
      memcpy(iplit.addr, "\0\0\0\0\0\0\0\0\0\0\xff\xff", 12);
      iplit.scopeid = 0;
    }
    if (memcmp(a, iplit.addr, 16) || iplit.scopeid != scopeid) continue;
    for (; *p && isspace((unsigned char)*p); p++);
    for (z = p; *z && !isspace((unsigned char)*z); z++);
    *z = 0;
    if (z - p < 256) {
      memcpy(buf, p, z - p + 1);
      break;
    }
  }
  fclose(f);
}

/* (the loopback's name without a hosts file: a host process's root has none) */
static void reverse_loopback(char *buf, const unsigned char *a, int family) {
  static const unsigned char loopback4[4] = {127, 0, 0, 1}, loopback6[16] = {[15] = 1}, v4mapped[12] = {[10] = 0xff, [11] = 0xff};
  if ((family == AF_INET && !memcmp(a, loopback4, 4)) ||
      (family == AF_INET6 && (!memcmp(a, loopback6, 16) || (!memcmp(a, v4mapped, 12) && !memcmp(a + 12, loopback4, 4)))))
    strcpy(buf, "localhost");
}

static void reverse_services(char *buf, int port, int dgram) {
  unsigned long svport;
  char line[128], *p, *z;
  FILE *f = fopen("/etc/services", "r");
  if (!f) return;
  while (fgets(line, sizeof line, f)) {
    if ((p = strchr(line, '#'))) *p++ = '\n', *p = 0;
    for (p = line; *p && !isspace((unsigned char)*p); p++);
    if (!*p) continue;
    *p++ = 0;
    svport = strtoul(p, &z, 10);
    if (svport != (unsigned long)port || z == p) continue;
    if (dgram && strncmp(z, "/udp", 4)) continue;
    if (!dgram && strncmp(z, "/tcp", 4)) continue;
    if (p - line > 32) continue;
    memcpy(buf, line, p - line);
    break;
  }
  fclose(f);
}

int getnameinfo(const struct sockaddr *__restrict sa, socklen_t sl, char *__restrict node, socklen_t nodelen,
                char *__restrict serv, socklen_t servlen, int flags) {
  char buf[256], num[3 * sizeof(int) + 1];
  int af = sa->sa_family;
  const unsigned char *a;
  unsigned scopeid;
  switch (af) {
    case AF_INET:
      if (sl < sizeof(struct sockaddr_in)) return EAI_FAMILY;
      a = (const void *)&((const struct sockaddr_in *)sa)->sin_addr;
      scopeid = 0;
      break;
    case AF_INET6:
      if (sl < sizeof(struct sockaddr_in6)) return EAI_FAMILY;
      a = (const void *)&((const struct sockaddr_in6 *)sa)->sin6_addr;
      scopeid = ((const struct sockaddr_in6 *)sa)->sin6_scope_id;
      break;
    default:
      return EAI_FAMILY;
  }
  if (node && nodelen) {
    buf[0] = 0;
    if (!(flags & NI_NUMERICHOST)) {
      reverse_hosts(buf, a, scopeid, af);
      if (!*buf) reverse_loopback(buf, a, af);
    }
    if (!*buf) {
      if (flags & NI_NAMEREQD) return EAI_NONAME;
      inet_ntop(af, a, buf, sizeof buf);
      if (scopeid) {
        char *p = itoa(num, scopeid);
        *--p = '%';
        strcat(buf, p);
      }
    }
    if (strlen(buf) >= nodelen) return EAI_OVERFLOW;
    strcpy(node, buf);
  }
  if (serv && servlen) {
    char *p = buf;
    int port = ntohs(((const struct sockaddr_in *)sa)->sin_port);
    buf[0] = 0;
    if (!(flags & NI_NUMERICSERV)) reverse_services(buf, port, flags & NI_DGRAM);
    if (!*p) p = itoa(num, port);
    if (strlen(p) >= servlen) return EAI_OVERFLOW;
    strcpy(serv, p);
  }
  return 0;
}

/* (with threads, a thread's, as errno) */
#ifdef _REENTRANT
_Thread_local int h_errno;
#else
int h_errno;
#endif

struct hostent *gethostbyname(const char *name) {
  static struct hostent he;
  static char canon[256], *aliases[1], *list[MAXADDRS + 1];
  static struct in_addr addrs[MAXADDRS];
  struct addrinfo hints = {.ai_family = AF_INET, .ai_socktype = SOCK_STREAM, .ai_flags = AI_CANONNAME}, *res = NULL;
  int e = getaddrinfo(name, NULL, &hints, &res);
  if (e) {
    h_errno = e == EAI_NONAME || e == EAI_NODATA ? HOST_NOT_FOUND : e == EAI_AGAIN ? TRY_AGAIN : NO_RECOVERY;
    return NULL;
  }
  int n = 0;
  for (struct addrinfo *p = res; p && n < MAXADDRS; p = p->ai_next) {
    addrs[n] = ((struct sockaddr_in *)p->ai_addr)->sin_addr;
    list[n] = (char *)&addrs[n];
    n++;
  }
  list[n] = NULL;
  aliases[0] = NULL;
  snprintf(canon, sizeof canon, "%s", res->ai_canonname ? res->ai_canonname : name);
  freeaddrinfo(res);
  he = (struct hostent){.h_name = canon, .h_aliases = aliases, .h_addrtype = AF_INET, .h_length = 4, .h_addr_list = list};
  return &he;
}

const char *hstrerror(int ecode) {
  switch (ecode) {
    case HOST_NOT_FOUND: return "Unknown host";
    case TRY_AGAIN: return "Host name lookup failure";
    case NO_RECOVERY: return "Unknown server error";
    case NO_DATA: return "No address associated with name";
    default: return "Unknown error";
  }
}

void herror(const char *msg) {
  fprintf(stderr, "%s%s%s\n", msg && *msg ? msg : "", msg && *msg ? ": " : "", hstrerror(h_errno));
}

struct hostent *gethostbyaddr(const void *a, socklen_t l, int af) {
  static struct hostent he;
  static char name[256], *aliases[1], *list[2];
  static unsigned char addr[16];
  union {
    struct sockaddr_in sin;
    struct sockaddr_in6 sin6;
  } sa;
  memset(&sa, 0, sizeof sa);
  socklen_t sl;
  if (af == AF_INET && l == 4) {
    sa.sin.sin_family = AF_INET;
    memcpy(&sa.sin.sin_addr, a, 4);
    sl = sizeof sa.sin;
  } else if (af == AF_INET6 && l == 16) {
    sa.sin6.sin6_family = AF_INET6;
    memcpy(&sa.sin6.sin6_addr, a, 16);
    sl = sizeof sa.sin6;
  } else {
    h_errno = NO_RECOVERY;
    errno = EINVAL;
    return NULL;
  }
  int e = getnameinfo((struct sockaddr *)&sa, sl, name, sizeof name, NULL, 0, NI_NAMEREQD);
  if (e) {
    h_errno = e == EAI_AGAIN ? TRY_AGAIN : e == EAI_NONAME ? HOST_NOT_FOUND : NO_RECOVERY;
    return NULL;
  }
  memcpy(addr, a, l);
  list[0] = (char *)addr;
  list[1] = NULL;
  aliases[0] = NULL;
  he = (struct hostent){.h_name = name, .h_aliases = aliases, .h_addrtype = af, .h_length = l, .h_addr_list = list};
  return &he;
}

static struct servent *servent_of(const char *name, int port, const char *proto) {
  static struct servent se;
  static char sname[33], sproto[4], *aliases[1];
  snprintf(sname, sizeof sname, "%s", name);
  snprintf(sproto, sizeof sproto, "%s", proto);
  aliases[0] = NULL;
  se = (struct servent){.s_name = sname, .s_aliases = aliases, .s_port = htons(port), .s_proto = sproto};
  return &se;
}

struct servent *getservbyname(const char *name, const char *prots) {
  struct service servs[MAXSERVS];
  int proto;
  char *end = "";
  /* a numeric port is not a service's record */
  strtoul(name, &end, 10);
  if (!*end) return NULL;
  if (!prots) proto = 0;
  else if (!strcmp(prots, "tcp")) proto = IPPROTO_TCP;
  else if (!strcmp(prots, "udp")) proto = IPPROTO_UDP;
  else return NULL;
  int cnt = lookup_serv(servs, name, proto, 0, 0);
  if (cnt <= 0) return NULL;
  return servent_of(name, servs[0].port, servs[0].proto == IPPROTO_TCP ? "tcp" : "udp");
}

struct servent *getservbyport(int port, const char *prots) {
  char buf[33] = "";
  int p = ntohs((uint16_t)port);
  if (prots && strcmp(prots, "tcp") && strcmp(prots, "udp")) return NULL;
  int dgram = prots && !strcmp(prots, "udp");
  reverse_services(buf, p, dgram);
  if (!*buf && !prots) reverse_services(buf, p, 1), dgram = 1;
  if (!*buf) return NULL;
  return servent_of(buf, p, dgram ? "udp" : "tcp");
}

/* musl's protocols (src/network/proto.c) */
static const struct { unsigned char num; const char *name; } protos[] = {
    {0, "ip"}, {1, "icmp"}, {2, "igmp"}, {3, "ggp"}, {4, "ipencap"}, {5, "st"}, {6, "tcp"}, {8, "egp"}, {12, "pup"},
    {17, "udp"}, {20, "hmp"}, {22, "xns-idp"}, {27, "rdp"}, {29, "iso-tp4"}, {36, "xtp"}, {37, "ddp"}, {38, "idpr-cmtp"},
    {41, "ipv6"}, {43, "ipv6-route"}, {44, "ipv6-frag"}, {45, "idrp"}, {46, "rsvp"}, {47, "gre"}, {50, "esp"}, {51, "ah"},
    {57, "skip"}, {58, "ipv6-icmp"}, {59, "ipv6-nonxt"}, {60, "ipv6-opts"}, {73, "rspf"}, {81, "vmtp"}, {89, "ospf"},
    {94, "ipip"}, {98, "encap"}, {103, "pim"}, {108, "ipcomp"}, {132, "sctp"}, {136, "udplite"}, {255, "raw"},
};

static struct protoent *protoent_of(int i) {
  static struct protoent pe;
  static char *aliases[1];
  aliases[0] = NULL;
  pe = (struct protoent){.p_name = (char *)protos[i].name, .p_aliases = aliases, .p_proto = protos[i].num};
  return &pe;
}

struct protoent *getprotobyname(const char *name) {
  for (size_t i = 0; i < sizeof protos / sizeof *protos; i++)
    if (!strcmp(name, protos[i].name)) return protoent_of(i);
  return NULL;
}

struct protoent *getprotobynumber(int num) {
  for (size_t i = 0; i < sizeof protos / sizeof *protos; i++)
    if (protos[i].num == num) return protoent_of(i);
  return NULL;
}
