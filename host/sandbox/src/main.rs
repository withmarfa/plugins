//! Starts one connector under Landlock and a default-deny seccomp filter.
//!
//! The process that reaches `exec` has both restrictions. A failure before
//! that exits without them, so a connector is never left partly sandboxed.

#![cfg_attr(not(target_os = "linux"), allow(unused))]

use std::env;
use std::ffi::{CString, OsString};
use std::io::{self, Write};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            let _ = writeln!(io::stderr(), "sandbox: {error}");
            ExitCode::from(1)
        }
    }
}

fn run() -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        linux::run()
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = env::args_os();
        Err("this launcher runs on Linux".to_string())
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use std::mem::zeroed;
    use std::ptr;

    const EXECUTE: u64 = 1 << 0;
    const READ_FILE: u64 = 1 << 2;
    const READ_DIR: u64 = 1 << 3;
    const RESOLVE_UNIX: u64 = 1 << 16;
    const PATH_BENEATH: u32 = 1;
    const RULESET_VERSION: usize = 1;
    const SECCOMP_SET_MODE_FILTER: i64 = 1;
    const SECCOMP_RET_ALLOW: u32 = 0x7fff_0000;
    const SECCOMP_RET_ERRNO: u32 = 0x0005_0000;
    const EPERM: u32 = 1;
    const BPF_LD_W_ABS: u16 = 0x20;
    const BPF_JMP_JEQ_K: u16 = 0x15;
    const BPF_RET_K: u16 = 0x06;
    const AF_UNIX: u32 = 1;
    const PRIO_PROCESS: u32 = 0;
    const F_SETOWN: u32 = 8;
    const F_SETSIG: u32 = 10;
    const F_SETOWN_EX: u32 = 15;
    const FIOSETOWN: u32 = 0x8901;
    const SIOCSPGRP: u32 = 0x8902;

    #[cfg(target_arch = "x86_64")]
    const AUDIT_ARCH: u32 = 0xC000_003E;
    #[cfg(target_arch = "aarch64")]
    const AUDIT_ARCH: u32 = 0xC000_00B7;

    const DATA_FILES: &[&str] = &[
        "/etc/ssl/openssl.cnf",
        "/etc/ssl/certs/ca-certificates.crt",
        "/etc/ssl/cert.pem",
        "/etc/pki/tls/certs/ca-bundle.crt",
        "/etc/resolv.conf",
        "/etc/hosts",
        "/etc/nsswitch.conf",
        "/etc/ld.so.cache",
    ];
    const ZONEINFO: &str = "/usr/share/zoneinfo";

    #[repr(C)]
    struct PathBeneath {
        allowed_access: u64,
        parent_fd: i32,
        _pad: u32,
    }

    pub fn run() -> Result<(), String> {
        let mut args = env::args_os().skip(1);
        let first = args.next().ok_or_else(usage)?;
        if first == "--abi" && args.next().is_none() {
            println!("{}", landlock_abi()?);
            return Ok(());
        }
        let node = PathBuf::from(&first);
        let code = PathBuf::from(args.next().ok_or_else(usage)?);
        let dash = args.next().ok_or_else(usage)?;
        if dash != "--" {
            return Err(usage());
        }
        let argv: Vec<OsString> = args.collect();
        if argv.is_empty() {
            return Err(usage());
        }

        let abi = landlock_abi()?;
        if abi < 3 {
            return Err("Landlock cannot restrict file truncation on this kernel".to_string());
        }
        // Fork before any `Command`: that can start a thread, and a later
        // fork would copy one thread holding a lock. Pathname sockets need
        // ABI 9. Below that, all Unix sockets must be denied, including
        // any that an NSS module would use to resolve external names.
        let deny_unix = abi < 9;
        if deny_unix && !dns_without_unix_sockets()? {
            return Err("could not verify DNS with Unix sockets denied on this kernel".to_string());
        }

        let mut libraries = shared_objects(&node)?;
        libraries.insert(0, node.clone());
        let mut ruleset = Ruleset::create(abi)?;
        for library in &libraries {
            ruleset.allow(library, EXECUTE | READ_FILE)?;
        }
        ruleset.allow(&code, READ_FILE)?;
        for path in DATA_FILES {
            let file = Path::new(path);
            if file.exists() {
                ruleset.allow(file, READ_FILE)?;
            }
        }
        let zoneinfo = Path::new(ZONEINFO);
        if zoneinfo.is_dir() {
            ruleset.allow(zoneinfo, READ_FILE | READ_DIR)?;
        }
        ruleset.restrict()?;
        let pid = unsafe { libc::getpid() };
        if pid <= 0 {
            return Err("this process has no pid".to_string());
        }
        install_filter(pid as u32, deny_unix)?;
        exec_argv(&argv)
    }

    fn usage() -> String {
        "usage: sandbox <node> <code> -- <argv>...".to_string()
    }

    fn landlock_abi() -> Result<i32, String> {
        let abi = unsafe {
            libc::syscall(
                libc::SYS_landlock_create_ruleset,
                ptr::null::<u8>(),
                0,
                RULESET_VERSION,
            )
        };
        if abi < 0 {
            return Err("landlock is not available".to_string());
        }
        Ok(abi as i32)
    }

    fn direct_dns(nsswitch: &str, resolv: &str) -> bool {
        // Other NSS services, actions or continuations can change which
        // resolver is called after a miss in /etc/hosts.
        let mut hosts = None;
        for line in nsswitch.lines() {
            let line = line.split('#').next().unwrap_or("").trim();
            if line.ends_with('\\') {
                return false;
            }
            if let Some((key, services)) = line.split_once(':') {
                if key.trim().eq_ignore_ascii_case("hosts") && hosts.replace(services).is_some() {
                    return false;
                }
            }
        }
        if !hosts.is_some_and(|s| s.split_whitespace().eq(["files", "dns"])) {
            return false;
        }
        let mut found = false;
        for line in resolv.lines() {
            let mut fields = line
                .split(['#', ';'])
                .next()
                .unwrap_or("")
                .split_whitespace();
            if fields.next() == Some("nameserver") {
                let Some(ip) = fields
                    .next()
                    .and_then(|s| s.parse::<std::net::IpAddr>().ok())
                else {
                    return false;
                };
                if fields.next().is_some() || ip.is_unspecified() || ip.is_multicast() {
                    return false;
                }
                found = true;
            }
        }
        found
    }

    /// Since glibc 2.34 the files and DNS NSS services are part of libc.
    /// Older versions may need a module outside the launcher's file rules.
    fn builtin_nss() -> bool {
        let version = unsafe { std::ffi::CStr::from_ptr(libc::gnu_get_libc_version()) };
        let mut parts = version
            .to_bytes()
            .split(|&c| c == b'.')
            .take(2)
            .map(|s| std::str::from_utf8(s).ok()?.parse::<u32>().ok());
        matches!(
            (parts.next().flatten(), parts.next().flatten()),
            (Some(2), Some(34..)) | (Some(3..), Some(_))
        )
    }

    fn dns_without_unix_sockets() -> Result<bool, String> {
        let (Ok(nsswitch), Ok(resolv)) = (
            std::fs::read_to_string("/etc/nsswitch.conf"),
            std::fs::read_to_string("/etc/resolv.conf"),
        ) else {
            return Ok(false);
        };
        if !builtin_nss() || !direct_dns(&nsswitch, &resolv) {
            return Ok(false);
        }
        let pid = unsafe { libc::fork() };
        if pid < 0 {
            return Err("could not check the hostname lookup".to_string());
        }
        if pid == 0 {
            let ok = install_filter(unsafe { libc::getpid() } as u32, true).is_ok()
                && localhost_resolves();
            unsafe { libc::_exit(if ok { 0 } else { 1 }) };
        }
        let mut status = 0;
        let waited = unsafe { libc::waitpid(pid, &mut status, 0) };
        if waited < 0 {
            return Err("could not check the hostname lookup".to_string());
        }
        Ok(libc::WIFEXITED(status) && libc::WEXITSTATUS(status) == 0)
    }

    fn localhost_resolves() -> bool {
        let mut hints: libc::addrinfo = unsafe { zeroed() };
        hints.ai_family = libc::AF_UNSPEC;
        hints.ai_socktype = libc::SOCK_STREAM;
        let name = CString::new("localhost").unwrap();
        let mut result: *mut libc::addrinfo = ptr::null_mut();
        let rc = unsafe { libc::getaddrinfo(name.as_ptr(), ptr::null(), &hints, &mut result) };
        if !result.is_null() {
            unsafe { libc::freeaddrinfo(result) };
        }
        rc == 0
    }

    fn shared_objects(node: &Path) -> Result<Vec<PathBuf>, String> {
        let output = std::process::Command::new(node)
            .env("LD_TRACE_LOADED_OBJECTS", "1")
            .output()
            .map_err(|_| format!("could not trace {}", node.display()))?;
        if !output.status.success() {
            return Err(format!("could not trace libraries for {}", node.display()));
        }
        let text = format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let mut paths = Vec::new();
        for line in text.lines() {
            if line.contains("linux-vdso") {
                continue;
            }
            let chosen = match line.split_once("=>") {
                Some((_, rest)) => rest.split_whitespace().next(),
                None => line.split_whitespace().next(),
            };
            if let Some(path) = chosen.filter(|path| path.starts_with('/')) {
                paths.push(PathBuf::from(path));
            }
        }
        if paths.is_empty() {
            return Err(format!("traced no libraries for {}", node.display()));
        }
        Ok(paths)
    }

    struct Ruleset {
        fd: i32,
        handled: u64,
        opened: Vec<i32>,
    }

    impl Ruleset {
        fn create(abi: i32) -> Result<Self, String> {
            let mut handled: u64 = (1 << 13) - 1;
            if abi >= 2 {
                handled |= 1 << 13;
            }
            if abi >= 3 {
                handled |= 1 << 14;
            }
            if abi >= 5 {
                handled |= 1 << 15;
            }
            if abi >= 9 {
                handled |= RESOLVE_UNIX;
            }
            let mut bytes = handled.to_ne_bytes().to_vec();
            if abi >= 4 {
                bytes.extend_from_slice(&0u64.to_ne_bytes());
            }
            if abi >= 6 {
                // Set, and never granted: abstract sockets and signals that
                // name another process stay outside the domain.
                let scoped: u64 = (1 << 0) | (1 << 1);
                bytes.extend_from_slice(&scoped.to_ne_bytes());
            }
            let fd = unsafe {
                libc::syscall(
                    libc::SYS_landlock_create_ruleset,
                    bytes.as_ptr(),
                    bytes.len(),
                    0,
                )
            };
            if fd < 0 {
                return Err("could not create the landlock ruleset".to_string());
            }
            Ok(Self {
                fd: fd as i32,
                handled,
                opened: Vec::new(),
            })
        }

        fn allow(&mut self, path: &Path, access: u64) -> Result<(), String> {
            let c_path = c_path(path)?;
            let file = unsafe { libc::open(c_path.as_ptr(), libc::O_PATH | libc::O_CLOEXEC) };
            if file < 0 {
                return Err(format!("could not open {}", path.display()));
            }
            self.opened.push(file);
            let allowed = access & self.handled & !RESOLVE_UNIX;
            let rule = PathBeneath {
                allowed_access: allowed,
                parent_fd: file,
                _pad: 0,
            };
            let added = unsafe {
                libc::syscall(
                    libc::SYS_landlock_add_rule,
                    self.fd,
                    PATH_BENEATH,
                    &rule as *const PathBeneath,
                    0,
                )
            };
            if added < 0 {
                return Err(format!("could not allow {}", path.display()));
            }
            Ok(())
        }

        fn restrict(self) -> Result<(), String> {
            // Landlock rejects a thread that can still gain privileges.
            let set = unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) };
            let refused = if set != 0 {
                Some(io::Error::last_os_error())
            } else {
                None
            };
            let restricted = if refused.is_none() {
                unsafe { libc::syscall(libc::SYS_landlock_restrict_self, self.fd, 0) }
            } else {
                0
            };
            let restrict_error = if restricted < 0 {
                Some(io::Error::last_os_error())
            } else {
                None
            };
            for fd in self.opened {
                unsafe { libc::close(fd) };
            }
            unsafe { libc::close(self.fd) };
            if let Some(error) = refused {
                return Err(format!("could not refuse new privileges: {error}"));
            }
            if let Some(error) = restrict_error {
                return Err(format!(
                    "could not restrict this process with landlock: {error}"
                ));
            }
            Ok(())
        }
    }

    fn c_path(path: &Path) -> Result<CString, String> {
        CString::new(path.as_os_str().as_bytes())
            .map_err(|_| format!("{} holds a NUL byte", path.display()))
    }

    fn exec_argv(argv: &[OsString]) -> Result<(), String> {
        let mut strings = Vec::with_capacity(argv.len());
        for arg in argv {
            strings.push(
                CString::new(arg.as_bytes())
                    .map_err(|_| "an argument holds a NUL byte".to_string())?,
            );
        }
        let mut pointers: Vec<*const libc::c_char> =
            strings.iter().map(|arg| arg.as_ptr()).collect();
        pointers.push(ptr::null());
        unsafe { libc::execvp(pointers[0], pointers.as_ptr()) };
        Err("could not start the connector".to_string())
    }

    fn install_filter(pid: u32, deny_unix: bool) -> Result<(), String> {
        let mut program = Vec::new();
        program.push(insn(BPF_LD_W_ABS, 0, 0, 4));
        // Use the same refusal for an unsupported architecture as for an unknown syscall.
        program.push(insn(BPF_JMP_JEQ_K, 1, 0, AUDIT_ARCH));
        program.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO | EPERM));
        program.push(insn(BPF_LD_W_ABS, 0, 0, 0));
        for number in [libc::SYS_socket, libc::SYS_socketpair] {
            program.extend(socket_family(number, deny_unix));
        }
        // Each of these names a process, or a signal, for the kernel to send
        // when a file is ready. Landlock stops that signal only from ABI 6.
        program.extend(refuse_commands(
            libc::SYS_fcntl,
            &[F_SETOWN, F_SETOWN_EX, F_SETSIG],
        ));
        program.extend(refuse_commands(libc::SYS_ioctl, &[FIOSETOWN, SIOCSPGRP]));
        for number in allowed() {
            program.push(insn(BPF_JMP_JEQ_K, 0, 1, number));
            program.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW));
        }
        program.extend(self_pid_block(libc::SYS_kill, pid, false));
        program.extend(self_pid_block(libc::SYS_tgkill, pid, false));
        program.extend(self_pid_block(libc::SYS_prlimit64, pid, true));
        for number in sched_calls() {
            program.extend(self_pid_block(number as i64, pid, true));
        }
        program.extend(priority_block(libc::SYS_setpriority, pid));
        program.extend(priority_block(libc::SYS_getpriority, pid));
        program.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO | EPERM));
        if program.len() > 4096 {
            return Err("the seccomp filter is too long".to_string());
        }
        apply(program.as_mut_slice())
    }

    fn apply(program: &mut [libc::sock_filter]) -> Result<(), String> {
        let set = unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) };
        if set != 0 {
            return Err("could not refuse new privileges".to_string());
        }
        let mut filter = libc::sock_fprog {
            len: program.len() as u16,
            filter: program.as_mut_ptr(),
        };
        let installed = unsafe {
            libc::syscall(
                libc::SYS_seccomp,
                SECCOMP_SET_MODE_FILTER,
                0,
                &mut filter as *mut libc::sock_fprog,
            )
        };
        if installed != 0 {
            return Err("could not install the seccomp filter".to_string());
        }
        Ok(())
    }

    fn insn(code: u16, jt: u8, jf: u8, k: u32) -> libc::sock_filter {
        libc::sock_filter { code, jt, jf, k }
    }

    /// Allows a call unless its second argument is one of `commands`. The
    /// kernel reads that argument as 32 bits, so its high half is ignored.
    fn refuse_commands(number: i64, commands: &[u32]) -> Vec<libc::sock_filter> {
        let mut block = vec![
            insn(BPF_JMP_JEQ_K, 0, 0, number as u32),
            insn(BPF_LD_W_ABS, 0, 0, 24),
        ];
        for command in commands {
            block.push(insn(BPF_JMP_JEQ_K, 0, 1, *command));
            block.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO | EPERM));
        }
        block.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW));
        finish(block)
    }

    /// `kill` and `tgkill` name this process. Scheduler calls also allow `0`,
    /// which names the calling process. Any other argument is `EPERM`.
    fn self_pid_block(number: i64, pid: u32, allow_zero: bool) -> Vec<libc::sock_filter> {
        let mut block = vec![
            insn(BPF_JMP_JEQ_K, 0, 0, number as u32),
            insn(BPF_LD_W_ABS, 0, 0, 16),
        ];
        if allow_zero {
            // A zero pid falls through to the high-half check two instructions on.
            block.push(insn(BPF_JMP_JEQ_K, 1, 0, 0));
        }
        block.extend([
            insn(BPF_JMP_JEQ_K, 0, 3, pid),
            insn(BPF_LD_W_ABS, 0, 0, 20),
            insn(BPF_JMP_JEQ_K, 0, 1, 0),
            insn(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW),
            insn(BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO | EPERM),
        ]);
        finish(block)
    }

    /// `which` is `PRIO_PROCESS` and `who` is `0` or this pid.
    fn priority_block(number: i64, pid: u32) -> Vec<libc::sock_filter> {
        let block = vec![
            insn(BPF_JMP_JEQ_K, 0, 0, number as u32),
            insn(BPF_LD_W_ABS, 0, 0, 16),
            insn(BPF_JMP_JEQ_K, 0, 8, PRIO_PROCESS),
            insn(BPF_LD_W_ABS, 0, 0, 20),
            insn(BPF_JMP_JEQ_K, 0, 6, 0),
            insn(BPF_LD_W_ABS, 0, 0, 24),
            insn(BPF_JMP_JEQ_K, 1, 0, 0),
            insn(BPF_JMP_JEQ_K, 0, 3, pid),
            insn(BPF_LD_W_ABS, 0, 0, 28),
            insn(BPF_JMP_JEQ_K, 0, 1, 0),
            insn(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW),
            insn(BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO | EPERM),
        ];
        finish(block)
    }

    /// Only Internet sockets and, when Landlock covers both address types, Unix sockets.
    fn socket_family(number: i64, deny_unix: bool) -> Vec<libc::sock_filter> {
        let mut block = vec![
            insn(BPF_JMP_JEQ_K, 0, 0, number as u32),
            insn(BPF_LD_W_ABS, 0, 0, 16),
        ];
        for family in [libc::AF_INET as u32, libc::AF_INET6 as u32, AF_UNIX] {
            if family != AF_UNIX || !deny_unix {
                block.push(insn(BPF_JMP_JEQ_K, 0, 1, family));
                block.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW));
            }
        }
        block.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO | EPERM));
        finish(block)
    }

    fn finish(mut block: Vec<libc::sock_filter>) -> Vec<libc::sock_filter> {
        block[0].jf = u8::try_from(block.len() - 1).expect("a seccomp block fits");
        block
    }

    fn sched_calls() -> [i64; 9] {
        [
            libc::SYS_sched_setaffinity,
            libc::SYS_sched_getaffinity,
            libc::SYS_sched_setscheduler,
            libc::SYS_sched_getscheduler,
            libc::SYS_sched_setparam,
            libc::SYS_sched_getparam,
            libc::SYS_sched_setattr,
            libc::SYS_sched_getattr,
            libc::SYS_sched_rr_get_interval,
        ]
    }

    fn allowed() -> Vec<u32> {
        let numbers = [
            libc::SYS_read,
            libc::SYS_write,
            libc::SYS_close,
            libc::SYS_fstat,
            libc::SYS_lseek,
            libc::SYS_mmap,
            libc::SYS_mprotect,
            libc::SYS_munmap,
            libc::SYS_brk,
            libc::SYS_mremap,
            libc::SYS_madvise,
            libc::SYS_msync,
            libc::SYS_pread64,
            libc::SYS_pwrite64,
            libc::SYS_readv,
            libc::SYS_writev,
            libc::SYS_preadv,
            libc::SYS_pwritev,
            libc::SYS_pipe2,
            libc::SYS_dup,
            libc::SYS_dup3,
            libc::SYS_flock,
            libc::SYS_fsync,
            libc::SYS_fdatasync,
            libc::SYS_ftruncate,
            libc::SYS_fallocate,
            libc::SYS_copy_file_range,
            libc::SYS_splice,
            libc::SYS_tee,
            libc::SYS_vmsplice,
            libc::SYS_getdents64,
            libc::SYS_getcwd,
            libc::SYS_readlinkat,
            libc::SYS_faccessat,
            libc::SYS_openat,
            libc::SYS_newfstatat,
            libc::SYS_statx,
            libc::SYS_connect,
            libc::SYS_accept4,
            libc::SYS_bind,
            libc::SYS_listen,
            libc::SYS_getsockname,
            libc::SYS_getpeername,
            libc::SYS_sendto,
            libc::SYS_recvfrom,
            libc::SYS_sendmsg,
            libc::SYS_recvmsg,
            libc::SYS_sendmmsg,
            libc::SYS_recvmmsg,
            libc::SYS_shutdown,
            libc::SYS_setsockopt,
            libc::SYS_getsockopt,
            libc::SYS_clone,
            libc::SYS_execve,
            libc::SYS_exit,
            libc::SYS_exit_group,
            libc::SYS_wait4,
            libc::SYS_waitid,
            libc::SYS_futex,
            libc::SYS_set_robust_list,
            libc::SYS_set_tid_address,
            libc::SYS_getrandom,
            libc::SYS_rt_sigaction,
            libc::SYS_rt_sigprocmask,
            libc::SYS_rt_sigreturn,
            libc::SYS_rt_sigtimedwait,
            libc::SYS_sigaltstack,
            libc::SYS_restart_syscall,
            libc::SYS_clock_gettime,
            libc::SYS_clock_getres,
            libc::SYS_clock_nanosleep,
            libc::SYS_nanosleep,
            libc::SYS_gettimeofday,
            libc::SYS_epoll_create1,
            libc::SYS_epoll_ctl,
            libc::SYS_epoll_pwait,
            libc::SYS_ppoll,
            libc::SYS_pselect6,
            libc::SYS_getpid,
            libc::SYS_getppid,
            libc::SYS_gettid,
            libc::SYS_getuid,
            libc::SYS_geteuid,
            libc::SYS_getgid,
            libc::SYS_getegid,
            libc::SYS_getresuid,
            libc::SYS_getresgid,
            libc::SYS_getgroups,
            libc::SYS_uname,
            libc::SYS_sysinfo,
            libc::SYS_getrlimit,
            libc::SYS_getrusage,
            libc::SYS_sched_yield,
            libc::SYS_sched_get_priority_min,
            libc::SYS_sched_get_priority_max,
            libc::SYS_capget,
            libc::SYS_prctl,
            libc::SYS_statfs,
            libc::SYS_fstatfs,
            libc::SYS_personality,
            libc::SYS_umask,
            libc::SYS_preadv2,
            libc::SYS_pwritev2,
            libc::SYS_faccessat2,
            libc::SYS_openat2,
            libc::SYS_clone3,
            libc::SYS_rseq,
            libc::SYS_close_range,
            libc::SYS_memfd_create,
            libc::SYS_membarrier,
            libc::SYS_getcpu,
            libc::SYS_epoll_pwait2,
            libc::SYS_futex_waitv,
            libc::SYS_eventfd2,
            libc::SYS_timerfd_create,
            libc::SYS_timerfd_settime,
            libc::SYS_timerfd_gettime,
            libc::SYS_landlock_create_ruleset,
            libc::SYS_landlock_add_rule,
            libc::SYS_landlock_restrict_self,
            libc::SYS_seccomp,
            #[cfg(target_arch = "x86_64")]
            libc::SYS_arch_prctl,
            #[cfg(target_arch = "x86_64")]
            libc::SYS_open,
            #[cfg(target_arch = "x86_64")]
            libc::SYS_stat,
            #[cfg(target_arch = "x86_64")]
            libc::SYS_lstat,
            #[cfg(target_arch = "x86_64")]
            libc::SYS_access,
            #[cfg(target_arch = "x86_64")]
            libc::SYS_readlink,
            #[cfg(target_arch = "x86_64")]
            libc::SYS_poll,
            #[cfg(target_arch = "x86_64")]
            libc::SYS_select,
            #[cfg(target_arch = "x86_64")]
            libc::SYS_dup2,
            #[cfg(target_arch = "x86_64")]
            libc::SYS_fork,
            #[cfg(target_arch = "x86_64")]
            libc::SYS_vfork,
            #[cfg(target_arch = "x86_64")]
            libc::SYS_pipe,
            #[cfg(target_arch = "x86_64")]
            libc::SYS_epoll_wait,
            #[cfg(target_arch = "x86_64")]
            libc::SYS_epoll_create,
            #[cfg(target_arch = "x86_64")]
            libc::SYS_mkdir,
            #[cfg(target_arch = "x86_64")]
            libc::SYS_unlink,
            #[cfg(target_arch = "x86_64")]
            libc::SYS_getdents,
        ];
        numbers.into_iter().map(|number| number as u32).collect()
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn older_abi_requires_direct_dns_for_names_outside_hosts() {
            let resolv = "search example.test\nnameserver 127.0.0.53\nnameserver ::1 # local\n";
            assert!(direct_dns(
                "passwd: files\nhosts: files dns # direct",
                resolv
            ));
            for nss in [
                "",
                "hosts: files",
                "hosts: files resolve dns",
                "hosts: files mdns4_minimal [NOTFOUND=return] dns",
                "hosts: files dns\nhosts: resolve",
                "hosts: files dns \\\n resolve",
            ] {
                assert!(!direct_dns(nss, resolv), "{nss}");
            }
            for config in [
                "",
                "# nameserver ::1",
                "nameserver",
                "nameserver example.test",
                "nameserver ::1\nnameserver malformed",
            ] {
                assert!(!direct_dns("hosts: files dns", config), "{config}");
            }
        }

        /// Runs `body` in a disposable process and answers its wait status.
        fn forked(body: impl FnOnce() -> bool) -> i32 {
            let child = unsafe { libc::fork() };
            assert!(child >= 0);
            if child == 0 {
                // A panic that left this process would end it with success.
                let ok = std::panic::catch_unwind(std::panic::AssertUnwindSafe(body));
                unsafe { libc::_exit(if matches!(ok, Ok(true)) { 0 } else { 1 }) };
            }
            let mut status = 0;
            assert_eq!(unsafe { libc::waitpid(child, &mut status, 0) }, child);
            status
        }

        /// Asks for `target` as the owner of a socket, then makes the socket
        /// readable. Answers whether the kernel took the owner.
        fn owner_signal(way: &str, target: i32, filtered: bool) -> bool {
            let mut ends = [0; 2];
            let pair =
                unsafe { libc::socketpair(libc::AF_UNIX, libc::SOCK_STREAM, 0, ends.as_mut_ptr()) };
            assert_eq!(pair, 0);
            if filtered {
                install_filter(unsafe { libc::getpid() } as u32, true).unwrap();
            }
            let (call, command) = match way {
                "F_SETOWN" => (libc::SYS_fcntl, F_SETOWN),
                "F_SETOWN_EX" => (libc::SYS_fcntl, F_SETOWN_EX),
                "FIOSETOWN" => (libc::SYS_ioctl, FIOSETOWN),
                "SIOCSPGRP" => (libc::SYS_ioctl, SIOCSPGRP),
                other => panic!("{other}"),
            };
            // `f_owner_ex`: a process, then its ID.
            let owner = [1, target];
            let argument = match way {
                "F_SETOWN" => target as i64,
                "F_SETOWN_EX" => owner.as_ptr() as i64,
                _ => &target as *const i32 as i64,
            };
            let set = unsafe { libc::syscall(call, ends[0], command, argument) };
            let refused = io::Error::last_os_error().raw_os_error() == Some(libc::EPERM);
            assert!(set == 0 || refused, "{way}");
            let flags = unsafe { libc::fcntl(ends[0], libc::F_SETFL, libc::O_ASYNC) };
            assert_eq!(flags, 0, "{way}");
            let wrote = unsafe { libc::write(ends[1], b"x".as_ptr().cast(), 1) };
            assert_eq!(wrote, 1, "{way}");
            set == 0
        }

        #[test]
        fn the_kernel_signals_no_other_process_for_a_connector() {
            for way in ["F_SETOWN", "F_SETOWN_EX", "FIOSETOWN", "SIOCSPGRP"] {
                for filtered in [false, true] {
                    let target = unsafe { libc::fork() };
                    assert!(target >= 0);
                    if target == 0 {
                        loop {
                            unsafe { libc::pause() };
                        }
                    }
                    let status = forked(|| owner_signal(way, target, filtered) != filtered);
                    // The first fatal signal to arrive is the one reported.
                    unsafe { libc::kill(target, libc::SIGKILL) };
                    let mut ended = 0;
                    assert_eq!(unsafe { libc::waitpid(target, &mut ended, 0) }, target);
                    assert_eq!(status, 0, "{way}, filtered: {filtered}");
                    assert_eq!(
                        libc::WTERMSIG(ended),
                        if filtered { libc::SIGKILL } else { libc::SIGIO },
                        "{way}, filtered: {filtered}"
                    );
                }
            }
        }

        #[test]
        fn a_connector_chooses_no_signal_for_a_file() {
            let choose = |filtered: bool| {
                forked(|| {
                    if filtered {
                        install_filter(unsafe { libc::getpid() } as u32, true).unwrap();
                    }
                    // A command is 32 bits: what is above them changes nothing.
                    [F_SETSIG as i64, F_SETSIG as i64 | 1 << 32]
                        .into_iter()
                        .all(|command| {
                            let set = unsafe {
                                libc::syscall(libc::SYS_fcntl, 0, command, libc::SIGKILL as i64)
                            };
                            let error = io::Error::last_os_error().raw_os_error();
                            if filtered {
                                set == -1 && error == Some(libc::EPERM)
                            } else {
                                set == 0
                            }
                        })
                })
            };
            assert_eq!(choose(false), 0);
            assert_eq!(choose(true), 0);
        }

        #[test]
        fn older_abi_socket_policy_still_resolves_localhost() {
            // Restrict a disposable process as on an ABI without pathname socket rules.
            let child = unsafe { libc::fork() };
            assert!(child >= 0);
            if child == 0 {
                let pid = unsafe { libc::getpid() };
                let ok = install_filter(pid as u32, true).is_ok()
                    && unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0) } == -1
                    && io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
                    && localhost_resolves();
                unsafe { libc::_exit(if ok { 0 } else { 1 }) };
            }
            let mut status = 0;
            assert_eq!(unsafe { libc::waitpid(child, &mut status, 0) }, child);
            assert!(libc::WIFEXITED(status));
            assert_eq!(libc::WEXITSTATUS(status), 0);
        }
    }
}
