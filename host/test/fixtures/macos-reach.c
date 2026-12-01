// Tries one thing the macOS sandbox profile must refuse, and prints what
// happened: "done", or "errno <n>" for a refusal. `target` is the live
// process the other modes name by its process ID.
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/filio.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/sockio.h>
#include <sys/sysctl.h>
#include <unistd.h>

static volatile sig_atomic_t signals, ended;

static void count(int number) {
  if (number == SIGTERM) ended = 1;
  else signals++;
}

static int target(void) {
  sigset_t held, open;
  sigemptyset(&open);
  sigemptyset(&held);
  sigaddset(&held, SIGIO);
  sigaddset(&held, SIGTERM);
  sigprocmask(SIG_BLOCK, &held, NULL);
  signal(SIGIO, count);
  signal(SIGTERM, count);
  printf("ready\n");
  fflush(stdout);
  while (!ended) sigsuspend(&open);
  printf("SIGIO %s\n", signals > 0 ? "arrived" : "never arrived");
  return 0;
}

static int said(int result) {
  if (result < 0) printf("errno %d\n", errno);
  else printf("done\n");
  return 0;
}

static int arguments(int name, int pid, const char *secret) {
  static char buffer[1 << 20];
  size_t size = sizeof buffer;
  int names[] = {CTL_KERN, name, pid};
  if (sysctl(names, 3, buffer, &size, NULL, 0) < 0) return said(-1);
  if (memmem(buffer, size, secret, strlen(secret)) == NULL) {
    printf("not found\n");
    return 0;
  }
  return said(0);
}

// Names `pid` as the owner of a socket, then makes the socket readable.
static int own(const char *mode, int pid) {
  struct sockaddr_in address = {
      .sin_family = AF_INET,
      .sin_addr.s_addr = htonl(INADDR_LOOPBACK),
  };
  socklen_t size = sizeof address;
  int on = 1;
  int receiver = socket(AF_INET, SOCK_DGRAM, 0);
  int sender = socket(AF_INET, SOCK_DGRAM, 0);
  if (bind(receiver, (struct sockaddr *)&address, size) < 0 ||
      getsockname(receiver, (struct sockaddr *)&address, &size) < 0 ||
      ioctl(receiver, FIOASYNC, &on) < 0)
    return 2;
  int result = strcmp(mode, "F_SETOWN") == 0
                   ? fcntl(receiver, F_SETOWN, pid)
                   : ioctl(receiver, SIOCSPGRP, &pid);
  said(result);
  if (sendto(sender, "x", 1, 0, (struct sockaddr *)&address, size) < 0)
    return 2;
  // Readable, then closed: the kernel has finished any signal by then.
  struct pollfd readable = {.fd = receiver, .events = POLLIN};
  if (poll(&readable, 1, -1) != 1) return 2;
  return close(receiver) == 0 ? 0 : 2;
}

int main(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "target") == 0) return target();
  if (argc < 3) return 2;
  const char *mode = argv[1];
  int pid = strcmp(argv[2], "self") == 0 ? getpid() : atoi(argv[2]);
  if (strcmp(mode, "core") == 0)
    return said(open(argv[2], O_CREAT | O_EXCL | O_WRONLY, 0600));
  if (strcmp(mode, "procinfo") == 0) {
    struct proc_bsdinfo info;
    int read = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof info);
    return said(read == sizeof info ? 0 : -1);
  }
  if (strcmp(mode, "KERN_PROCARGS") == 0 && argc == 4)
    return arguments(KERN_PROCARGS, pid, argv[3]);
  if (strcmp(mode, "KERN_PROCARGS2") == 0 && argc == 4)
    return arguments(KERN_PROCARGS2, pid, argv[3]);
  if (strcmp(mode, "F_SETOWN") == 0 || strcmp(mode, "SIOCSPGRP") == 0)
    return own(mode, pid);
  return 2;
}
