//! Starts one connector under Landlock and a default-deny seccomp filter.
//!
//! The process that reaches `exec` has both restrictions. A failure before
//! that exits without them, so a connector is never left partly sandboxed.
//! Unless the connector may reach all of this machine, this process stays
//! as its supervisor and decides each `connect` and `bind` (`supervise.rs`).

#![cfg_attr(not(target_os = "linux"), allow(unused))]

mod machine;
#[cfg(target_os = "linux")]
mod supervise;

use std::env;
use std::ffi::{CString, OsString};
use std::io::{self, Write};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(failure) => {
            let _ = writeln!(io::stderr(), "sandbox: {}", failure.message);
            ExitCode::from(if failure.unavailable { UNAVAILABLE } else { 1 })
        }
    }
}

const UNAVAILABLE: u8 = 69;

#[derive(Debug, PartialEq)]
struct Failure {
    unavailable: bool,
    message: String,
}

impl Failure {
    fn unavailable(message: String) -> Self {
        Self {
            unavailable: true,
            message,
        }
    }
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        Self {
            unavailable: false,
            message,
        }
    }
}

fn run() -> Result<(), Failure> {
    #[cfg(target_os = "linux")]
    {
        linux::run()
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = env::args_os();
        Err("this launcher runs on Linux".to_string().into())
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use crate::machine::Reach;
    use crate::supervise::{self, Addressed, Policy};
    use std::os::fd::{FromRawFd, OwnedFd};
    use std::ptr;

    const EXECUTE: u64 = 1 << 0;
    const READ_FILE: u64 = 1 << 2;
    const READ_DIR: u64 = 1 << 3;
    const RESOLVE_UNIX: u64 = 1 << 16;
    // From this ABI, Landlock refuses a Unix socket with a path unless a
    // rule allows it. Below it, the filter refuses every Unix socket.
    const UNIX_ABI: i32 = 9;
    const PATH_BENEATH: u32 = 1;
    const RULESET_VERSION: usize = 1;
    const SECCOMP_SET_MODE_FILTER: i64 = 1;
    const SECCOMP_RET_ALLOW: u32 = 0x7fff_0000;
    const SECCOMP_RET_ERRNO: u32 = 0x0005_0000;
    const SECCOMP_RET_USER_NOTIF: u32 = 0x7fc0_0000;
    const SECCOMP_FILTER_FLAG_NEW_LISTENER: i64 = 1 << 3;
    const EPERM: u32 = 1;
    const ENOSYS: u32 = 38;
    const NAMESPACES: u32 = (libc::CLONE_NEWNS
        | libc::CLONE_NEWCGROUP
        | libc::CLONE_NEWUTS
        | libc::CLONE_NEWIPC
        | libc::CLONE_NEWUSER
        | libc::CLONE_NEWPID
        | libc::CLONE_NEWNET) as u32;
    const BPF_LD_W_ABS: u16 = 0x20;
    const BPF_ALU_AND_K: u16 = 0x54;
    const BPF_JMP_JEQ_K: u16 = 0x15;
    const BPF_JMP_JSET_K: u16 = 0x45;
    const BPF_RET_K: u16 = 0x06;
    const AF_UNIX: u32 = 1;
    const AF_NETLINK: u32 = 16;
    const NETLINK_ROUTE: u32 = 0;
    const PRIO_PROCESS: u32 = 0;
    const F_SETOWN: u32 = 8;
    const F_SETSIG: u32 = 10;
    const F_SETOWN_EX: u32 = 15;
    const FIOSETOWN: u32 = 0x8901;
    const SIOCSPGRP: u32 = 0x8902;
    const PR_SET_PDEATHSIG: u32 = 1;
    const MSG_FASTOPEN: u32 = 0x2000_0000;
    const SOCKET_FLAGS: u32 = (libc::SOCK_NONBLOCK | libc::SOCK_CLOEXEC) as u32;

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
        "/etc/host.conf",
        "/etc/gai.conf",
        NSSWITCH,
        "/etc/ld.so.cache",
    ];
    const NSSWITCH: &str = "/etc/nsswitch.conf";
    const RESOLVED: &str = "/run/systemd/resolve/io.systemd.Resolve";
    const AVAHI: &str = "/run/avahi-daemon/socket";
    const ZONEINFO: &str = "/usr/share/zoneinfo";

    #[repr(C)]
    struct PathBeneath {
        allowed_access: u64,
        parent_fd: i32,
        _pad: u32,
    }

    impl Failure {
        // What a refused Landlock or seccomp call says. Only these errors
        // mean the kernel lacks or forbids it. A connector can bring about
        // others, such as `ENOMEM`, or `ENOTSUPP` when its sockets hold the
        // memory the kernel keeps for filters.
        pub(crate) fn of(what: &str, error: io::Error) -> Self {
            let unavailable = matches!(
                error.raw_os_error(),
                Some(libc::ENOSYS | libc::EOPNOTSUPP | libc::EINVAL | libc::EPERM)
            );
            Self {
                unavailable,
                message: format!("{what}: {error}"),
            }
        }
    }

    pub fn run() -> Result<(), Failure> {
        let mut args = env::args_os().skip(1);
        let first = args.next().ok_or_else(usage)?;
        if first == "--abi" && args.next().is_none() {
            println!("{}", landlock_abi()?);
            return Ok(());
        }
        if first == "--inputs" {
            let node = PathBuf::from(args.next().ok_or_else(usage)?);
            if args.next().is_some() {
                return Err(usage().into());
            }
            return Ok(print_inputs(&Inputs::find(&node, landlock_abi()?)?)?);
        }
        let node = PathBuf::from(&first);
        let code = PathBuf::from(args.next().ok_or_else(usage)?);
        let mut ports = Vec::new();
        let mut all = false;
        loop {
            let next = args.next().ok_or_else(usage)?;
            if next == "--" {
                break;
            }
            if next == "--this-machine" {
                all = true;
            } else if next == "--port" {
                let port = args.next().ok_or_else(usage)?;
                let port = port
                    .to_str()
                    .and_then(|text| text.parse::<u16>().ok())
                    .filter(|&port| port != 0)
                    .ok_or_else(usage)?;
                ports.push(port);
            } else {
                return Err(usage().into());
            }
        }
        let reach = if all { Reach::All } else { Reach::Ports(ports) };
        let argv: Vec<OsString> = args.collect();
        if argv.is_empty() {
            return Err(usage().into());
        }

        let abi = landlock_abi()?;
        if abi < 3 {
            return Err(Failure::unavailable(
                "Landlock cannot restrict file truncation on this kernel".to_string(),
            ));
        }
        let inputs = Inputs::find(&node, abi)?;
        let sockets = Sockets {
            unix: abi >= UNIX_ABI,
            route: inputs.resolver.route,
        };
        let confine = || confine(abi, &node, &code, &inputs);
        let filter = |addressed: Addressed| install_filter(own_pid(), sockets, addressed);
        let exec = || {
            // The filter refuses internet datagrams, so glibc asks nameservers over TCP.
            let options = env::var("RES_OPTIONS").unwrap_or_default();
            env::set_var("RES_OPTIONS", format!("{options} use-vc").trim_start());
            exec_argv(&argv)
        };
        match reach {
            Reach::All => {
                confine()?;
                filter(Addressed::Allow)
                    .map_err(|error| Failure::of("could not install the seccomp filter", error))?;
                Err(exec().into())
            }
            Reach::Ports(ports) => {
                // The sockets `confine` allows, since the supervisor connects them.
                let unix = inputs
                    .resolver
                    .sockets
                    .iter()
                    .copied()
                    .filter(|path| sockets.unix && Path::new(path).exists())
                    .collect();
                supervise::run(
                    Policy {
                        ports,
                        unix,
                        resolv_conf: PathBuf::from("/etc/resolv.conf"),
                    },
                    supervise::Child {
                        confine,
                        filter,
                        exec,
                    },
                )
            }
        }
    }

    fn usage() -> String {
        "usage: sandbox <node> <code> [--port <port>]... [--this-machine] -- <argv>... | --abi | --inputs <node>".to_string()
    }

    fn own_pid() -> u32 {
        unsafe { libc::getpid() as u32 }
    }

    fn confine(abi: i32, node: &Path, code: &Path, inputs: &Inputs) -> Result<(), Failure> {
        let mut ruleset = Ruleset::create(abi)?;
        ruleset.allow(node, EXECUTE | READ_FILE)?;
        for library in &inputs.libraries {
            ruleset.allow(library, EXECUTE | READ_FILE)?;
        }
        ruleset.allow(code, READ_FILE)?;
        for path in DATA_FILES.iter().chain(&inputs.resolver.files) {
            let file = Path::new(path);
            if file.exists() {
                ruleset.allow(file, READ_FILE)?;
            }
        }
        for path in &inputs.resolver.sockets {
            let socket = Path::new(path);
            if socket.exists() {
                ruleset.allow(socket, RESOLVE_UNIX)?;
            }
        }
        let zoneinfo = Path::new(ZONEINFO);
        if zoneinfo.is_dir() {
            ruleset.allow(zoneinfo, READ_FILE | READ_DIR)?;
        }
        ruleset.restrict()
    }

    fn landlock_abi() -> Result<i32, Failure> {
        let abi = unsafe {
            syscall(
                libc::SYS_landlock_create_ruleset,
                [ptr::null::<u8>() as _, 0, RULESET_VERSION as _],
            )
        };
        if abi < 0 {
            let error = io::Error::last_os_error();
            return Err(Failure::of("landlock is not available", error));
        }
        Ok(abi as i32)
    }

    struct Inputs {
        libraries: Vec<PathBuf>,
        resolver: Resolver,
    }

    impl Inputs {
        fn find(node: &Path, abi: i32) -> Result<Self, Failure> {
            // glibc also takes its defaults, `files` and `dns`, when it
            // cannot read this file.
            let nsswitch = std::fs::read(NSSWITCH).unwrap_or_default();
            let services = host_services(&String::from_utf8_lossy(&nsswitch))?;
            let libraries = shared_objects(node, &services)?;
            let installed = |service: &str| {
                let module = module(service);
                libraries
                    .iter()
                    .any(|path| path.file_name().is_some_and(|name| name == module.as_str()))
            };
            let resolver = Resolver::plan(&services, installed, abi)?;
            Ok(Self {
                libraries,
                resolver,
            })
        }
    }

    fn print_inputs(inputs: &Inputs) -> Result<(), String> {
        let mut out = io::stdout().lock();
        let resolver = &inputs.resolver;
        let named = DATA_FILES
            .iter()
            .chain(&resolver.files)
            .chain(&resolver.sockets)
            .map(Path::new);
        for path in inputs.libraries.iter().map(PathBuf::as_path).chain(named) {
            out.write_all(path.as_os_str().as_bytes())
                .and_then(|()| out.write_all(b"\n"))
                .map_err(|error| format!("could not print the inputs: {error}"))?;
        }
        Ok(())
    }

    // The services glibc may ask for a hostname, in the order first named.
    // The answer a service gives decides whether the next is asked, so each
    // one has to work.
    fn host_services(nsswitch: &str) -> Result<Vec<String>, Failure> {
        let mut found: Vec<String> = Vec::new();
        for line in nsswitch.lines() {
            let line = line.split('#').next().unwrap_or("");
            let Some((key, services)) = line.split_once(':') else {
                continue;
            };
            if key.trim() != "hosts" {
                continue;
            }
            // An action such as `[NOTFOUND=return]` can hold spaces and can
            // touch the service before it.
            let mut rest = services;
            let mut names = String::new();
            while let Some((before, after)) = rest.split_once('[') {
                names.push_str(before);
                names.push(' ');
                rest = after.split_once(']').map_or("", |(_, after)| after);
            }
            names.push_str(rest);
            for name in names.split_whitespace() {
                let plain = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
                if !name.chars().all(plain) {
                    return Err(Failure::unavailable(format!(
                        "could not read the hosts line in {NSSWITCH}"
                    )));
                }
                if !found.iter().any(|service| service == name) {
                    found.push(name.to_string());
                }
            }
        }
        if found.is_empty() {
            found = vec!["files".to_string(), "dns".to_string()];
        }
        Ok(found)
    }

    fn module(service: &str) -> String {
        format!("libnss_{service}.so.2")
    }

    #[derive(Debug, Default, PartialEq)]
    struct Resolver {
        files: Vec<&'static str>,
        sockets: Vec<&'static str>,
        route: bool,
    }

    impl Resolver {
        fn plan(
            services: &[String],
            installed: impl Fn(&str) -> bool,
            abi: i32,
        ) -> Result<Self, Failure> {
            let mut plan = Self::default();
            for service in services {
                let name = service.as_str();
                // glibc skips a service whose module is not installed.
                if !matches!(name, "files" | "dns") && !installed(name) {
                    continue;
                }
                let socket = match name {
                    // `mymachines` finds only containers, through the system
                    // bus, which reaches far more than names. Refused, it
                    // answers that it is unavailable, and those names fail.
                    "files" | "dns" | "mymachines" => None,
                    "myhostname" => {
                        plan.route = true;
                        None
                    }
                    "resolve" => Some(RESOLVED),
                    "mdns_minimal" | "mdns4_minimal" | "mdns6_minimal" => Some(AVAHI),
                    "mdns" | "mdns4" | "mdns6" => {
                        if !plan.files.contains(&"/etc/mdns.allow") {
                            plan.files.push("/etc/mdns.allow");
                        }
                        Some(AVAHI)
                    }
                    _ => {
                        return Err(Failure::unavailable(format!(
                            "{NSSWITCH} uses {name} for hosts, which the sandbox cannot allow"
                        )));
                    }
                };
                let Some(socket) = socket else { continue };
                if abi < UNIX_ABI {
                    return Err(Failure::unavailable(format!(
                        "{NSSWITCH} uses {name} for hosts, and this kernel cannot allow only its Unix socket"
                    )));
                }
                if !plan.sockets.contains(&socket) {
                    plan.sockets.push(socket);
                }
            }
            Ok(plan)
        }
    }

    fn shared_objects(node: &Path, services: &[String]) -> Result<Vec<PathBuf>, String> {
        let modules: Vec<String> = services.iter().map(|service| module(service)).collect();
        let output = std::process::Command::new(node)
            .env("LD_TRACE_LOADED_OBJECTS", "1")
            .env("LD_PRELOAD", modules.join(" "))
            .output()
            .map_err(|_| format!("could not trace {}", node.display()))?;
        if !output.status.success() {
            return Err(format!("could not trace libraries for {}", node.display()));
        }
        let mut paths = Vec::new();
        for line in String::from_utf8_lossy(&output.stdout).lines() {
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
        fn create(abi: i32) -> Result<Self, Failure> {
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
            if abi >= UNIX_ABI {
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
                syscall(
                    libc::SYS_landlock_create_ruleset,
                    [bytes.as_ptr() as _, bytes.len() as _, 0],
                )
            };
            if fd < 0 {
                let error = io::Error::last_os_error();
                return Err(Failure::of("could not create the landlock ruleset", error));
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
            let allowed = access & self.handled;
            let rule = PathBeneath {
                allowed_access: allowed,
                parent_fd: file,
                _pad: 0,
            };
            let added = unsafe {
                syscall(
                    libc::SYS_landlock_add_rule,
                    [
                        self.fd as _,
                        PATH_BENEATH as _,
                        &rule as *const PathBeneath as _,
                        0,
                    ],
                )
            };
            if added < 0 {
                return Err(format!("could not allow {}", path.display()));
            }
            Ok(())
        }

        fn restrict(self) -> Result<(), Failure> {
            // Landlock rejects a thread that can still gain privileges.
            let set = unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) };
            let refused = if set != 0 {
                Some(io::Error::last_os_error())
            } else {
                None
            };
            let restricted = if refused.is_none() {
                unsafe { syscall(libc::SYS_landlock_restrict_self, [self.fd as _, 0]) }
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
                return Err(Failure::of("could not refuse new privileges", error));
            }
            if let Some(error) = restrict_error {
                return Err(Failure::of(
                    "could not restrict this process with landlock",
                    error,
                ));
            }
            Ok(())
        }
    }

    fn c_path(path: &Path) -> Result<CString, String> {
        CString::new(path.as_os_str().as_bytes())
            .map_err(|_| format!("{} holds a NUL byte", path.display()))
    }

    fn exec_argv(argv: &[OsString]) -> String {
        let mut strings = Vec::with_capacity(argv.len());
        for arg in argv {
            match CString::new(arg.as_bytes()) {
                Ok(arg) => strings.push(arg),
                Err(_) => return "an argument holds a NUL byte".to_string(),
            }
        }
        let mut pointers: Vec<*const libc::c_char> =
            strings.iter().map(|arg| arg.as_ptr()).collect();
        pointers.push(ptr::null());
        unsafe { libc::execvp(pointers[0], pointers.as_ptr()) };
        "could not start the connector".to_string()
    }

    #[derive(Clone, Copy)]
    pub(crate) struct Sockets {
        pub(crate) unix: bool,
        pub(crate) route: bool,
    }

    // The listener when `connect` and `bind` go to the supervisor.
    pub(crate) fn install_filter(
        pid: u32,
        sockets: Sockets,
        addressed: Addressed,
    ) -> Result<Option<OwnedFd>, io::Error> {
        let mut program = Vec::new();
        program.push(insn(BPF_LD_W_ABS, 0, 0, 4));
        // Use the same refusal for an unsupported architecture as for an unknown syscall.
        program.push(insn(BPF_JMP_JEQ_K, 1, 0, AUDIT_ARCH));
        program.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO | EPERM));
        program.push(insn(BPF_LD_W_ABS, 0, 0, 0));
        for number in [libc::SYS_socket, libc::SYS_socketpair] {
            program.extend(socket_family(number, sockets));
        }
        let (on_addressed, flags) = match addressed {
            Addressed::Allow => (SECCOMP_RET_ALLOW, 0),
            Addressed::Notify => (SECCOMP_RET_USER_NOTIF, SECCOMP_FILTER_FLAG_NEW_LISTENER),
        };
        for number in [libc::SYS_connect, libc::SYS_bind] {
            program.push(insn(BPF_JMP_JEQ_K, 0, 1, number as u32));
            program.push(insn(BPF_RET_K, 0, 0, on_addressed));
        }
        // `MSG_FASTOPEN` connects a TCP socket to an address in memory the
        // filter cannot read. A socket set to `TCP_FASTOPEN_CONNECT` sends
        // to the address its `connect` named.
        program.extend(refuse_flag(libc::SYS_sendto, 3, MSG_FASTOPEN));
        program.extend(refuse_flag(libc::SYS_sendmsg, 2, MSG_FASTOPEN));
        program.extend(refuse_flag(libc::SYS_sendmmsg, 3, MSG_FASTOPEN));
        // Each of these names a process, or a signal, for the kernel to send
        // when a file is ready. Landlock stops that signal only from ABI 6.
        program.extend(refuse_commands(
            libc::SYS_fcntl,
            1,
            &[F_SETOWN, F_SETOWN_EX, F_SETSIG],
        ));
        program.extend(refuse_commands(libc::SYS_ioctl, 1, &[FIOSETOWN, SIOCSPGRP]));
        // Without its death signal, a connector would outlive its supervisor.
        program.extend(refuse_commands(libc::SYS_prctl, 0, &[PR_SET_PDEATHSIG]));
        program.extend(threads_only());
        // Its flags are in memory, which a filter cannot read. glibc uses
        // `clone` where this is missing.
        program.push(insn(BPF_JMP_JEQ_K, 0, 1, libc::SYS_clone3 as u32));
        program.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO | ENOSYS));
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
        assert!(program.len() <= 4096, "the seccomp filter is too long");
        let listener = apply(program.as_mut_slice(), flags)?;
        Ok(listener)
    }

    fn apply(program: &mut [libc::sock_filter], flags: i64) -> Result<Option<OwnedFd>, io::Error> {
        if unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) } != 0 {
            return Err(io::Error::last_os_error());
        }
        let mut filter = libc::sock_fprog {
            len: program.len() as u16,
            filter: program.as_mut_ptr(),
        };
        let installed = unsafe {
            syscall(
                libc::SYS_seccomp,
                [
                    SECCOMP_SET_MODE_FILTER,
                    flags,
                    &mut filter as *mut libc::sock_fprog as _,
                ],
            )
        };
        if installed < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok((flags & SECCOMP_FILTER_FLAG_NEW_LISTENER != 0)
            .then(|| unsafe { OwnedFd::from_raw_fd(installed as i32) }))
    }

    // glibc and musl read each argument of `syscall` as a `long`. Passed as an
    // `i32`, its upper half is undefined, such as on x86_64's stack for the sixth.
    pub(crate) unsafe fn syscall<const N: usize>(
        number: libc::c_long,
        args: [libc::c_long; N],
    ) -> libc::c_long {
        const { assert!(N <= 6) };
        let mut all = [0; 6];
        all[..N].copy_from_slice(&args);
        libc::syscall(number, all[0], all[1], all[2], all[3], all[4], all[5])
    }

    fn insn(code: u16, jt: u8, jf: u8, k: u32) -> libc::sock_filter {
        libc::sock_filter { code, jt, jf, k }
    }

    // Allows a call unless the argument at `at` is one of `commands`. The
    // kernel reads that argument as 32 bits, so its high half is ignored.
    fn refuse_commands(number: i64, at: u32, commands: &[u32]) -> Vec<libc::sock_filter> {
        let mut block = vec![
            insn(BPF_JMP_JEQ_K, 0, 0, number as u32),
            insn(BPF_LD_W_ABS, 0, 0, argument(at)),
        ];
        for command in commands {
            block.push(insn(BPF_JMP_JEQ_K, 0, 1, *command));
            block.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO | EPERM));
        }
        block.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW));
        finish(block)
    }

    // Allows a call unless the flags at `at`, an `int`, hold `flag`.
    fn refuse_flag(number: i64, at: u32, flag: u32) -> Vec<libc::sock_filter> {
        finish(vec![
            insn(BPF_JMP_JEQ_K, 0, 0, number as u32),
            insn(BPF_LD_W_ABS, 0, 0, argument(at)),
            insn(BPF_JMP_JSET_K, 0, 1, flag),
            insn(BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO | EPERM),
            insn(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW),
        ])
    }

    // The low half of an argument, where a little-endian `seccomp_data` keeps it.
    fn argument(at: u32) -> u32 {
        16 + 8 * at
    }

    // Allows `clone` to start a thread. The flags are its first argument,
    // and the kernel reads only their low half.
    fn threads_only() -> Vec<libc::sock_filter> {
        finish(vec![
            insn(BPF_JMP_JEQ_K, 0, 0, libc::SYS_clone as u32),
            insn(BPF_LD_W_ABS, 0, 0, 16),
            insn(BPF_JMP_JSET_K, 2, 0, NAMESPACES),
            insn(BPF_JMP_JSET_K, 0, 1, libc::CLONE_THREAD as u32),
            insn(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW),
            insn(BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO | EPERM),
        ])
    }

    // `kill` and `tgkill` name this process. Scheduler calls also allow `0`,
    // which names the calling process. Any other argument is `EPERM`.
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

    // An internet socket is TCP alone: a datagram, or another protocol's
    // message, can name its address in memory the filter cannot read.
    fn socket_family(number: i64, sockets: Sockets) -> Vec<libc::sock_filter> {
        let mut block = vec![
            insn(BPF_JMP_JEQ_K, 0, 0, number as u32),
            insn(BPF_LD_W_ABS, 0, 0, argument(0)),
            insn(BPF_JMP_JEQ_K, 1, 0, libc::AF_INET as u32),
            insn(BPF_JMP_JEQ_K, 0, 8, libc::AF_INET6 as u32),
            insn(BPF_LD_W_ABS, 0, 0, argument(1)),
            insn(BPF_ALU_AND_K, 0, 0, !SOCKET_FLAGS),
            insn(BPF_JMP_JEQ_K, 0, 4, libc::SOCK_STREAM as u32),
            insn(BPF_LD_W_ABS, 0, 0, argument(2)),
            insn(BPF_JMP_JEQ_K, 1, 0, 0),
            insn(BPF_JMP_JEQ_K, 0, 1, libc::IPPROTO_TCP as u32),
            insn(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW),
            insn(BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO | EPERM),
        ];
        if sockets.unix {
            block.push(insn(BPF_JMP_JEQ_K, 0, 1, AF_UNIX));
            block.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW));
        }
        if sockets.route {
            // Other netlink protocols list what else the machine runs, such
            // as every process's sockets.
            block.extend([
                insn(BPF_JMP_JEQ_K, 0, 3, AF_NETLINK),
                insn(BPF_LD_W_ABS, 0, 0, 32),
                insn(BPF_JMP_JEQ_K, 0, 1, NETLINK_ROUTE),
                insn(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW),
            ]);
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
            libc::SYS_getsockname,
            libc::SYS_getpeername,
            libc::SYS_recvfrom,
            libc::SYS_recvmsg,
            libc::SYS_recvmmsg,
            libc::SYS_shutdown,
            libc::SYS_setsockopt,
            libc::SYS_getsockopt,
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
        use std::mem::size_of;

        const INTERNET: Sockets = Sockets {
            unix: false,
            route: false,
        };

        fn names(services: &str) -> Vec<String> {
            services.split_whitespace().map(str::to_string).collect()
        }

        #[test]
        fn every_service_on_a_hosts_line_is_found() {
            for (nsswitch, expected) in [
                ("", "files dns"),
                ("passwd: files systemd\n", "files dns"),
                ("# hosts: wins\nhosts:\tfiles dns # wins\n", "files dns"),
                (
                    "hosts: mymachines resolve [!UNAVAIL=return] files myhostname dns",
                    "mymachines resolve files myhostname dns",
                ),
                (
                    "hosts: files mdns4_minimal[NOTFOUND=return SUCCESS=continue]dns",
                    "files mdns4_minimal dns",
                ),
                (
                    "hosts: files dns\nhosts: files resolve",
                    "files dns resolve",
                ),
                ("hosts: dns [NOTFOUND=return", "dns"),
            ] {
                assert_eq!(
                    host_services(nsswitch).unwrap(),
                    names(expected),
                    "{nsswitch}"
                );
            }
            for nsswitch in ["hosts: files dns \\", "hosts: ../evil", "hosts: a:b"] {
                assert!(
                    host_services(nsswitch).unwrap_err().unavailable,
                    "{nsswitch}"
                );
            }
        }

        #[test]
        fn a_lookup_gets_the_sockets_and_files_its_services_use() {
            let plan =
                |services: &str, abi: i32| Resolver::plan(&names(services), |_| true, abi).unwrap();
            assert_eq!(plan("files dns", 3), Resolver::default());
            assert_eq!(
                plan("files myhostname dns", 3),
                Resolver {
                    route: true,
                    ..Resolver::default()
                }
            );
            assert_eq!(
                plan("mymachines resolve files mdns4_minimal mdns4 mdns6 dns", 9),
                Resolver {
                    files: vec!["/etc/mdns.allow"],
                    sockets: vec![RESOLVED, AVAHI],
                    route: false,
                }
            );
        }

        #[test]
        fn a_lookup_the_sandbox_cannot_allow_stops_the_start() {
            let plan = |services: &str, abi: i32| Resolver::plan(&names(services), |_| true, abi);
            for service in ["resolve", "mdns4_minimal", "mdns4"] {
                let Failure {
                    unavailable,
                    message,
                } = plan(service, 8).unwrap_err();
                assert!(unavailable);
                assert!(
                    message.contains(service) && message.contains("kernel"),
                    "{message}"
                );
                assert!(plan(service, 9).is_ok());
            }
            let wins = plan("files wins dns", 9).unwrap_err();
            assert!(wins.unavailable && wins.message.contains("wins"));
            // glibc skips these too, since no module of theirs is installed.
            let absent = Resolver::plan(&names("files wins mymachines resolve dns"), |_| false, 3);
            assert_eq!(absent, Ok(Resolver::default()));
        }

        #[test]
        fn only_what_no_connector_can_cause_makes_the_sandbox_unavailable() {
            // The kernel's own ENOTSUPP: no memory is left for filters, and
            // a connector's sockets can hold it.
            const ENOTSUPP: i32 = 524;
            for (error, unavailable) in [
                (libc::ENOSYS, true),
                (libc::EOPNOTSUPP, true),
                (libc::EINVAL, true),
                (libc::EPERM, true),
                (libc::EAGAIN, false),
                (libc::EMFILE, false),
                (libc::ENFILE, false),
                (libc::ENOMEM, false),
                (libc::ENOSPC, false),
                (ENOTSUPP, false),
            ] {
                let failure = Failure::of("x", io::Error::from_raw_os_error(error));
                assert_eq!(failure.unavailable, unavailable, "{error}");
            }
            assert!(!Failure::from("could not open x".to_string()).unavailable);
        }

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

        fn owner_signal(way: &str, target: i32, filtered: bool) -> bool {
            let mut ends = [0; 2];
            let pair =
                unsafe { libc::socketpair(libc::AF_UNIX, libc::SOCK_STREAM, 0, ends.as_mut_ptr()) };
            assert_eq!(pair, 0);
            if filtered {
                install_filter(unsafe { libc::getpid() } as u32, INTERNET, Addressed::Allow)
                    .unwrap();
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
            let set = unsafe { syscall(call, [ends[0] as _, command as _, argument]) };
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
                    let mut ready = [0; 2];
                    assert_eq!(unsafe { libc::pipe(ready.as_mut_ptr()) }, 0);
                    let target = unsafe { libc::fork() };
                    assert!(target >= 0);
                    if target == 0 {
                        unsafe { libc::write(ready[1], b"x".as_ptr().cast(), 1) };
                        loop {
                            unsafe { libc::pause() };
                        }
                    }
                    // From glibc 2.41, a child blocks every signal until it returns from
                    // `fork`: a `SIGIO` sent before then waits, and the later `SIGKILL`
                    // ends the target first.
                    let mut byte = 0u8;
                    let read = unsafe { libc::read(ready[0], ptr::from_mut(&mut byte).cast(), 1) };
                    assert_eq!(read, 1);
                    for end in ready {
                        unsafe { libc::close(end) };
                    }
                    let status = forked(|| owner_signal(way, target, filtered) != filtered);
                    // The first fatal signal a process does not block is the one reported.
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
                        install_filter(
                            unsafe { libc::getpid() } as u32,
                            INTERNET,
                            Addressed::Allow,
                        )
                        .unwrap();
                    }
                    // A command is 32 bits: what is above them changes nothing.
                    [F_SETSIG as i64, F_SETSIG as i64 | 1 << 32]
                        .into_iter()
                        .all(|command| {
                            let set = unsafe {
                                syscall(libc::SYS_fcntl, [0, command, libc::SIGKILL as _])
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

        fn clone_error(number: i64, flags: i32) -> i32 {
            let made = unsafe { syscall(number, [flags as _, 0, 0, 0, 0]) };
            match made {
                0 => unsafe { libc::_exit(0) },
                -1 => io::Error::last_os_error().raw_os_error().unwrap(),
                child => {
                    let mut status = 0;
                    assert_eq!(
                        unsafe { libc::waitpid(child as i32, &mut status, 0) },
                        child as i32
                    );
                    0
                }
            }
        }

        fn filtered(filter: bool, body: impl FnOnce() -> bool) -> bool {
            forked(|| {
                if filter {
                    install_filter(unsafe { libc::getpid() } as u32, INTERNET, Addressed::Allow)
                        .unwrap();
                }
                body()
            }) == 0
        }

        #[test]
        fn a_connector_makes_no_process() {
            let calls = [
                (libc::SYS_clone, libc::SIGCHLD),
                (libc::SYS_clone, libc::CLONE_VM | libc::SIGCHLD),
                #[cfg(target_arch = "x86_64")]
                (libc::SYS_fork, 0),
            ];
            for (number, flags) in calls {
                // A child that shares this memory needs a stack of its own,
                // so only the filter is asked for one.
                if flags & libc::CLONE_VM == 0 {
                    assert!(filtered(false, || clone_error(number, flags) == 0));
                }
                assert!(
                    filtered(true, || clone_error(number, flags) == libc::EPERM),
                    "{number} {flags:#x}"
                );
            }
            #[cfg(target_arch = "x86_64")]
            assert!(filtered(true, || clone_error(libc::SYS_vfork, 0) == libc::EPERM));
        }

        #[test]
        fn a_connector_makes_no_namespace() {
            let shared = libc::CLONE_VM | libc::CLONE_FS | libc::SIGCHLD;
            for namespace in [
                libc::CLONE_NEWNS,
                libc::CLONE_NEWCGROUP,
                libc::CLONE_NEWUTS,
                libc::CLONE_NEWIPC,
                libc::CLONE_NEWUSER,
                libc::CLONE_NEWPID,
                libc::CLONE_NEWNET,
            ] {
                // The kernel refuses a thread that shares no signals, so it
                // answers EINVAL for each of these it is given to read.
                let thread = libc::CLONE_THREAD | namespace;
                let error = |flags: i32| move || clone_error(libc::SYS_clone, flags);
                assert!(filtered(false, || error(thread)() == libc::EINVAL));
                assert!(
                    filtered(true, || error(thread)() == libc::EPERM),
                    "{namespace:#x}"
                );
                assert!(filtered(true, || error(namespace | shared)() == libc::EPERM));
            }
            let thread = || clone_error(libc::SYS_clone, libc::CLONE_THREAD) == libc::EINVAL;
            assert!(filtered(true, thread));
        }

        #[test]
        fn a_connector_starts_threads_without_clone3() {
            // Too short for the kernel to read, which is how it says it has
            // the call.
            let error = || {
                unsafe { syscall(libc::SYS_clone3, [0, 0]) };
                io::Error::last_os_error().raw_os_error()
            };
            assert!(filtered(false, || error() == Some(libc::EINVAL)));
            assert!(filtered(true, || error() == Some(libc::ENOSYS)));
            for filter in [false, true] {
                assert!(filtered(filter, || {
                    std::thread::spawn(|| 7).join().is_ok_and(|n| n == 7)
                }));
            }
        }

        #[test]
        fn only_the_sockets_a_lookup_needs_can_be_made() {
            let makes = |sockets: Sockets, family: i32, kind: i32, protocol: i32| {
                forked(|| {
                    install_filter(unsafe { libc::getpid() } as u32, sockets, Addressed::Allow)
                        .unwrap();
                    let fd = unsafe { libc::socket(family, kind, protocol) };
                    let refused = io::Error::last_os_error().raw_os_error() == Some(libc::EPERM);
                    assert!(fd >= 0 || refused);
                    fd >= 0
                }) == 0
            };
            const SOCK_DIAG: i32 = 4;
            let stream = libc::SOCK_STREAM;
            let datagram = libc::SOCK_DGRAM;
            for (unix, route) in [(false, false), (true, false), (false, true), (true, true)] {
                let sockets = Sockets { unix, route };
                assert!(makes(sockets, libc::AF_INET, stream, 0));
                assert!(makes(sockets, libc::AF_INET6, stream, libc::IPPROTO_TCP));
                assert_eq!(makes(sockets, libc::AF_UNIX, datagram, 0), unix);
                assert_eq!(makes(sockets, libc::AF_NETLINK, datagram, 0), route);
                assert!(!makes(sockets, libc::AF_NETLINK, datagram, SOCK_DIAG));
            }
        }

        #[test]
        fn an_internet_socket_is_tcp_alone() {
            const IPPROTO_MPTCP: i32 = 262;
            let flags = libc::SOCK_NONBLOCK | libc::SOCK_CLOEXEC;
            // The filter answers EPERM before the kernel reads the call.
            let refused = |filter: bool, family: i32, kind: i32, protocol: i32| {
                filtered(filter, || {
                    let fd = unsafe { libc::socket(family, kind, protocol) };
                    fd < 0 && io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
                })
            };
            for family in [libc::AF_INET, libc::AF_INET6] {
                assert!(!refused(true, family, libc::SOCK_STREAM | flags, 0));
                assert!(!refused(true, family, libc::SOCK_STREAM, libc::IPPROTO_TCP));
                // The witness: outside the filter the kernel makes each, or
                // refuses it for a reason of its own.
                for (kind, protocol) in [
                    (libc::SOCK_DGRAM, 0),
                    (libc::SOCK_DGRAM | flags, libc::IPPROTO_UDP),
                    (libc::SOCK_STREAM, IPPROTO_MPTCP),
                    (libc::SOCK_STREAM, libc::IPPROTO_UDP),
                ] {
                    assert!(
                        !refused(false, family, kind, protocol),
                        "{family} {kind:#x} {protocol}"
                    );
                    assert!(
                        refused(true, family, kind, protocol),
                        "{family} {kind:#x} {protocol}"
                    );
                }
            }
        }

        // A listener on 127.0.0.1, and a TCP socket of this process.
        fn listening() -> (std::net::TcpListener, i32) {
            let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let socket = unsafe { libc::socket(libc::AF_INET, libc::SOCK_STREAM, 0) };
            assert!(socket >= 0);
            (server, socket)
        }

        fn address_of(server: &std::net::TcpListener) -> libc::sockaddr_in {
            let std::net::SocketAddr::V4(at) = server.local_addr().unwrap() else {
                panic!("not IPv4");
            };
            libc::sockaddr_in {
                sin_family: libc::AF_INET as u16,
                sin_port: at.port().to_be(),
                sin_addr: libc::in_addr {
                    s_addr: u32::from(*at.ip()).to_be(),
                },
                sin_zero: [0; 8],
            }
        }

        #[test]
        fn fast_open_connects_through_connect_alone() {
            for filter in [false, true] {
                let (server, socket) = listening();
                let to = address_of(&server);
                let sent = filtered(filter, || {
                    let sent = unsafe {
                        libc::sendto(
                            socket,
                            b"x".as_ptr().cast(),
                            1,
                            libc::MSG_FASTOPEN,
                            (&to as *const libc::sockaddr_in).cast(),
                            size_of::<libc::sockaddr_in>() as u32,
                        )
                    };
                    let error = io::Error::last_os_error().raw_os_error();
                    // The witness connects, through Fast Open or the usual handshake.
                    if filter {
                        sent == -1 && error == Some(libc::EPERM)
                    } else {
                        sent == 1
                    }
                });
                assert!(sent, "filtered: {filter}");
            }
            for call in ["sendmsg", "sendmmsg"] {
                let (_server, socket) = listening();
                assert!(
                    filtered(true, || {
                        let sent = unsafe {
                            if call == "sendmsg" {
                                let header: libc::msghdr = std::mem::zeroed();
                                libc::sendmsg(socket, &header, libc::MSG_FASTOPEN) as i32
                            } else {
                                let mut one: libc::mmsghdr = std::mem::zeroed();
                                libc::sendmmsg(socket, &mut one, 1, libc::MSG_FASTOPEN as _)
                            }
                        };
                        sent == -1 && io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
                    }),
                    "{call}"
                );
            }
        }

        #[test]
        fn a_connector_listens_for_no_connection() {
            let listens = |filter: bool| {
                filtered(filter, || {
                    let kind = libc::SOCK_STREAM | libc::SOCK_NONBLOCK;
                    let fd = unsafe { libc::socket(libc::AF_INET, kind, 0) };
                    // `listen` binds a socket that has no address yet.
                    let listened = unsafe { libc::listen(fd, 1) };
                    let refused = io::Error::last_os_error().raw_os_error() == Some(libc::EPERM);
                    let accepted =
                        unsafe { libc::accept4(fd, ptr::null_mut(), ptr::null_mut(), 0) };
                    let error = io::Error::last_os_error().raw_os_error();
                    if filter {
                        listened == -1 && refused && accepted == -1 && error == Some(libc::EPERM)
                    } else {
                        listened == 0 && accepted == -1 && error == Some(libc::EAGAIN)
                    }
                })
            };
            assert!(listens(false));
            assert!(listens(true));
        }

        #[test]
        fn a_connector_has_no_io_uring() {
            let setup = || {
                let mut params = [0u8; 120];
                let fd =
                    unsafe { syscall(libc::SYS_io_uring_setup, [1, params.as_mut_ptr() as _]) };
                if fd >= 0 {
                    0
                } else {
                    io::Error::last_os_error().raw_os_error().unwrap()
                }
            };
            // Where the kernel or a container gives it, the witness has one.
            let outside = forked(|| setup() == 0) == 0;
            assert!(
                filtered(true, || setup() == libc::EPERM),
                "outside: {outside}"
            );
        }

        #[test]
        fn a_connector_keeps_its_death_signal() {
            let set = |signal: i32| unsafe { libc::prctl(libc::PR_SET_PDEATHSIG, signal, 0, 0, 0) };
            assert!(filtered(false, || set(0) == 0));
            assert!(filtered(true, || {
                set(0) == -1 && io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
            }));
            let name = c"connector";
            assert!(filtered(true, || unsafe {
                libc::prctl(libc::PR_SET_NAME, name.as_ptr(), 0, 0, 0) == 0
            }));
        }
    }
}
