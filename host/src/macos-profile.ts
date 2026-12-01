/**
 * Keep the system bootstrap rules. Replace the import's file and outbound
 * grants, which include all of /usr/share and the system logging socket.
 */
export function macosProfile(): string {
  return [
    "(version 1)",
    "(deny default)",
    '(import "system.sb")',
    '(deny file-read* network-outbound (subpath "/"))',
    '(deny file-test-existence (subpath "/usr/share"))',
    '(deny file-write-create (prefix "/cores/"))',
    // Another process's environment holds its keys. `kern.procargs2` reads
    // it unless both its name and the process information are denied.
    '(deny sysctl-read (sysctl-name-prefix "kern.procargs"))',
    "(deny process-info*)",
    "(allow process-info* (target self))",
    // The kernel sends a socket's owner SIGIO and checks no permission. No
    // rule covers the same request made with `FIOSETOWN`, or on a pipe.
    "(deny system-fcntl (fcntl-command F_SETOWN))",
    "(deny socket-ioctl (ioctl-command SIOCSPGRP))",
    // dyld opens the root directory. The pinned Node reads this OpenSSL config.
    '(allow file-read* (literal "/") (literal "/System/Library/OpenSSL/openssl.cnf"))',
    '(allow process-exec (literal (param "NODE")))',
    '(allow file-read* file-test-existence (literal (param "NODE")) (literal (param "CODE")))',
    '(allow file-read-metadata file-test-existence (path-ancestors (param "NODE")) (path-ancestors (param "CODE")))',
    '(allow file-read* file-test-existence (literal "/private/var/empty") (literal "/private/etc/ssl/cert.pem"))',
    '(allow file-read-metadata file-test-existence (literal "/etc") (literal "/var") (literal "/private/etc/localtime"))',
    '(allow file-read* file-test-existence (subpath "/private/var/db/timezone"))',
    '(allow file-read* file-test-existence (literal "/private/etc/resolv.conf") (literal "/private/var/run/resolv.conf"))',
    '(allow mach-lookup (global-name "com.apple.SystemConfiguration.DNSConfiguration"))',
    '(allow network-outbound (literal "/private/var/run/mDNSResponder"))',
    "(allow system-socket)",
    "(allow network-bind (local udp))",
    '(allow network-outbound (remote ip "*:*"))',
    "(allow signal (target self))",
    "",
  ].join("\n");
}

/** The working directory a sandboxed macOS connector starts in. */
export const macosEmpty = "/private/var/empty";
