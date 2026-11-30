/**
 * The operating-system rules for Node and its connector bundle. `system.sb` allows the
 * resolver these literals name, and nothing under the caller's home.
 * `NODE` and `CODE` are the `-D` parameters.
 */
export function macosProfile(): string {
  return [
    "(version 1)",
    "(deny default)",
    '(import "system.sb")',
    '(allow process-exec (literal (param "NODE")))',
    '(allow file-read* (literal (param "NODE")) (literal (param "CODE")))',
    '(allow file-read-metadata (path-ancestors (param "NODE")) (path-ancestors (param "CODE")))',
    '(allow file-read* (literal "/private/var/empty"))',
    '(allow file-read* (literal "/private/etc/resolv.conf") (literal "/private/var/run/resolv.conf"))',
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
