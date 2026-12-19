//! Runs the connector as a child whose every `connect` this process decides.
//!
//! The child sends each `connect` here through seccomp user notification.
//! For each one this process takes the child's socket and a copy of the
//! address, decides on that copy and connects the socket itself, so the
//! child cannot change either after the check. When the kernel or a
//! container refuses what this needs, the child runs with `connect` open,
//! keeping the rest of its sandbox, and this process says why on stderr.

use crate::machine::{self, Rule};
use crate::Failure;
use std::io::{self, Write};
use std::mem::{size_of, zeroed};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

pub enum Connect {
    Allow,
    Notify,
}

pub struct Policy {
    pub ports: Vec<u16>,
    // The pathname Unix sockets the child's Landlock rules allow.
    pub unix: Vec<&'static str>,
}

pub struct Child<C, F, E> {
    pub confine: C,
    pub filter: F,
    pub exec: E,
}

// The host's probe reads what follows it as the reason (`host/src/probe.ts`).
const OPEN_NOTE: &str = "this machine stays open";

const SO_DOMAIN: i32 = 39;
const FORWARDED: [i32; 6] = [
    libc::SIGHUP,
    libc::SIGINT,
    libc::SIGQUIT,
    libc::SIGUSR1,
    libc::SIGUSR2,
    libc::SIGTERM,
];
const ADDRESS_MAX: usize = size_of::<libc::sockaddr_storage>();

// A value the parent reads back from the child's copy of its memory.
static WITNESS: AtomicU64 = AtomicU64::new(0x6d61_7266_612d_7362);

/// Never returns in this process: it ends as the child ends, with its exit
/// code or by its signal.
pub fn run<C, F, E>(policy: Policy, child: Child<C, F, E>) -> Result<(), Failure>
where
    C: FnOnce() -> Result<(), Failure>,
    F: Fn(Connect) -> Result<Option<OwnedFd>, io::Error>,
    E: FnOnce() -> String,
{
    let mut ends = [0; 2];
    let paired = unsafe {
        libc::socketpair(
            libc::AF_UNIX,
            libc::SOCK_SEQPACKET | libc::SOCK_CLOEXEC,
            0,
            ends.as_mut_ptr(),
        )
    };
    if paired != 0 {
        return Err(format!(
            "could not make a socket pair: {}",
            io::Error::last_os_error()
        )
        .into());
    }
    let (ours, theirs) = unsafe { (OwnedFd::from_raw_fd(ends[0]), OwnedFd::from_raw_fd(ends[1])) };
    let parent = unsafe { libc::getpid() };
    let before = block_signals()?;
    let pid = unsafe { libc::fork() };
    if pid < 0 {
        let error = io::Error::last_os_error();
        unsafe { libc::pthread_sigmask(libc::SIG_SETMASK, &before, std::ptr::null_mut()) };
        return Err(format!("could not start the connector: {error}").into());
    }
    if pid == 0 {
        drop(ours);
        let failure = in_child(parent, &theirs, &before, child);
        let _ = writeln!(io::stderr(), "sandbox: {}", failure.message);
        unsafe {
            libc::_exit(if failure.unavailable {
                crate::UNAVAILABLE.into()
            } else {
                1
            })
        };
    }
    // The child holds its end of the pair at the same number until it starts the connector.
    let held = theirs.as_raw_fd();
    drop(theirs);
    let supervised = supervise_or_say(pid, &ours, held);
    drop(ours);
    if let Some((listener, pidfd)) = supervised {
        let served = Arc::new(Served {
            listener,
            pidfd,
            policy,
        });
        // Without this thread the listener closes, and each connect fails.
        let _ = std::thread::Builder::new()
            .stack_size(256 * 1024)
            .spawn(move || served.serve());
    }
    wait_for(pid)
}

fn in_child<C, F, E>(
    parent: libc::pid_t,
    socket: &OwnedFd,
    before: &libc::sigset_t,
    child: Child<C, F, E>,
) -> Failure
where
    C: FnOnce() -> Result<(), Failure>,
    F: Fn(Connect) -> Result<Option<OwnedFd>, io::Error>,
    E: FnOnce() -> String,
{
    // The signal goes when the thread that forked ends, which is the
    // parent's main thread, since it waits for this child until it exits.
    if unsafe { libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0) } != 0 {
        return format!(
            "could not tie the connector to its supervisor: {}",
            io::Error::last_os_error()
        )
        .into();
    }
    if unsafe { libc::getppid() } != parent {
        return "the supervisor ended before the connector started"
            .to_string()
            .into();
    }
    let mut word = [0u8; 1];
    if unsafe { libc::read(socket.as_raw_fd(), word.as_mut_ptr().cast(), 1) } != 1 {
        return "the supervisor ended before the connector started"
            .to_string()
            .into();
    }
    if let Err(failure) = (child.confine)() {
        return failure;
    }
    let message = if word[0] == b'S' {
        match (child.filter)(Connect::Notify) {
            Ok(Some(listener)) => Message::Listener(listener),
            Ok(None) => return "the seccomp filter gave no listener".to_string().into(),
            Err(error) => match listener_refused(&error) {
                Some(why) => match (child.filter)(Connect::Allow) {
                    Ok(_) => Message::Open(why),
                    Err(error) => {
                        return Failure::of("could not install the seccomp filter", error)
                    }
                },
                None => return Failure::of("could not install the seccomp filter", error),
            },
        }
    } else {
        if let Err(error) = (child.filter)(Connect::Allow) {
            return Failure::of("could not install the seccomp filter", error);
        }
        Message::Open(String::new())
    };
    if let Err(error) = send(socket, &message) {
        return format!("could not reach the supervisor: {error}").into();
    }
    drop(message);
    unsafe { libc::pthread_sigmask(libc::SIG_SETMASK, before, std::ptr::null_mut()) };
    (child.exec)().into()
}

enum Message {
    Listener(OwnedFd),
    Open(String),
}

fn listener_refused(error: &io::Error) -> Option<String> {
    match error.raw_os_error() {
        Some(libc::EBUSY) => Some(format!(
            "{OPEN_NOTE}: another seccomp listener is in place, as some containers set up"
        )),
        Some(libc::EINVAL) => Some(format!(
            "{OPEN_NOTE}: this kernel cannot hand a connection to a supervisor (seccomp user notification)"
        )),
        _ => None,
    }
}

// Says 'S' once the child's sockets and memory can be read from here, and
// returns the listener the child then sends; otherwise says why on stderr.
fn supervise_or_say(pid: libc::pid_t, socket: &OwnedFd, held: RawFd) -> Option<(OwnedFd, OwnedFd)> {
    let check = reachable(pid, held);
    let word: &[u8] = if check.is_ok() { b"S" } else { b"D" };
    if unsafe { libc::write(socket.as_raw_fd(), word.as_ptr().cast(), 1) } != 1 {
        return None;
    }
    let why = match (check, receive(socket)) {
        (Ok(pidfd), Some(Message::Listener(listener))) => return Some((listener, pidfd)),
        (Err(why), _) | (Ok(_), Some(Message::Open(why))) => why,
        // The child failed, and says why itself.
        (Ok(_), None) => return None,
    };
    let _ = writeln!(io::stderr(), "sandbox: {why}");
    None
}

fn reachable(pid: libc::pid_t, held: RawFd) -> Result<OwnedFd, String> {
    let pidfd = pidfd_open(pid).map_err(|error| refused("pidfd_open", &error))?;
    pidfd_getfd(&pidfd, held).map_err(|error| refused("pidfd_getfd", &error))?;
    let mut copy = [0u8; 8];
    read_memory(pid, WITNESS.as_ptr() as u64, &mut copy)
        .map_err(|error| refused("process_vm_readv", &error))?;
    if u64::from_ne_bytes(copy) != WITNESS.load(Ordering::Relaxed) {
        return Err(format!(
            "{OPEN_NOTE}: process_vm_readv read memory that is not the connector's"
        ));
    }
    Ok(pidfd)
}

fn refused(call: &str, error: &io::Error) -> String {
    match error.raw_os_error() {
        Some(libc::ENOSYS) => format!("{OPEN_NOTE}: this kernel has no {call}"),
        Some(libc::EPERM | libc::EACCES) => format!(
            "{OPEN_NOTE}: {call} is refused here, as a container's seccomp profile or Yama's ptrace_scope can do ({error})"
        ),
        _ => format!("{OPEN_NOTE}: {call} failed ({error})"),
    }
}

fn send(socket: &OwnedFd, message: &Message) -> io::Result<()> {
    let (text, fd) = match message {
        Message::Listener(listener) => (&b"L"[..], Some(listener.as_raw_fd())),
        Message::Open(why) => (why.as_bytes(), None),
    };
    let body: &[u8] = if text.is_empty() { b" " } else { text };
    let mut part = libc::iovec {
        iov_base: body.as_ptr() as *mut libc::c_void,
        iov_len: body.len(),
    };
    let mut control = [0u64; 4];
    let mut header: libc::msghdr = unsafe { zeroed() };
    header.msg_iov = &mut part;
    header.msg_iovlen = 1;
    if let Some(fd) = fd {
        let space = unsafe { libc::CMSG_SPACE(size_of::<RawFd>() as u32) } as usize;
        header.msg_control = control.as_mut_ptr().cast();
        header.msg_controllen = space as _;
        unsafe {
            let first = libc::CMSG_FIRSTHDR(&header);
            (*first).cmsg_level = libc::SOL_SOCKET;
            (*first).cmsg_type = libc::SCM_RIGHTS;
            (*first).cmsg_len = libc::CMSG_LEN(size_of::<RawFd>() as u32) as _;
            std::ptr::write_unaligned(libc::CMSG_DATA(first).cast::<RawFd>(), fd);
        }
    }
    if unsafe { libc::sendmsg(socket.as_raw_fd(), &header, 0) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn receive(socket: &OwnedFd) -> Option<Message> {
    let mut body = [0u8; 512];
    let mut part = libc::iovec {
        iov_base: body.as_mut_ptr().cast(),
        iov_len: body.len(),
    };
    let mut control = [0u64; 4];
    let mut header: libc::msghdr = unsafe { zeroed() };
    header.msg_iov = &mut part;
    header.msg_iovlen = 1;
    header.msg_control = control.as_mut_ptr().cast();
    header.msg_controllen = size_of::<[u64; 4]>() as _;
    let got = unsafe { libc::recvmsg(socket.as_raw_fd(), &mut header, libc::MSG_CMSG_CLOEXEC) };
    if got <= 0 {
        return None;
    }
    let mut passed = None;
    unsafe {
        let mut each = libc::CMSG_FIRSTHDR(&header);
        while !each.is_null() {
            if (*each).cmsg_level == libc::SOL_SOCKET && (*each).cmsg_type == libc::SCM_RIGHTS {
                let fd = std::ptr::read_unaligned(libc::CMSG_DATA(each).cast::<RawFd>());
                passed = Some(OwnedFd::from_raw_fd(fd));
            }
            each = libc::CMSG_NXTHDR(&header, each);
        }
    }
    let text = &body[..got as usize];
    match passed {
        Some(listener) if text == b"L" => Some(Message::Listener(listener)),
        Some(_) => None,
        None => Some(Message::Open(
            String::from_utf8_lossy(text).trim().to_string(),
        )),
    }
}

fn block_signals() -> Result<libc::sigset_t, Failure> {
    unsafe {
        let mut set: libc::sigset_t = zeroed();
        libc::sigemptyset(&mut set);
        for signal in FORWARDED.iter().chain(&[libc::SIGCHLD]) {
            libc::sigaddset(&mut set, *signal);
        }
        let mut before: libc::sigset_t = zeroed();
        if libc::pthread_sigmask(libc::SIG_BLOCK, &set, &mut before) != 0 {
            return Err("could not hold the connector's signals".to_string().into());
        }
        Ok(before)
    }
}

fn wait_for(pid: libc::pid_t) -> ! {
    let mut set: libc::sigset_t = unsafe { zeroed() };
    unsafe {
        libc::sigemptyset(&mut set);
        for signal in FORWARDED.iter().chain(&[libc::SIGCHLD]) {
            libc::sigaddset(&mut set, *signal);
        }
    }
    loop {
        let mut status = 0;
        let ended = unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) };
        if ended == pid {
            end_as(status);
        }
        if ended < 0 && io::Error::last_os_error().raw_os_error() != Some(libc::EINTR) {
            unsafe { libc::_exit(1) };
        }
        let mut signal = 0;
        if unsafe { libc::sigwait(&set, &mut signal) } != 0 || signal == libc::SIGCHLD {
            continue;
        }
        unsafe { libc::kill(pid, signal) };
    }
}

fn end_as(status: i32) -> ! {
    if libc::WIFEXITED(status) {
        std::process::exit(libc::WEXITSTATUS(status));
    }
    let signal = libc::WTERMSIG(status);
    unsafe {
        libc::signal(signal, libc::SIG_DFL);
        let none = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        libc::setrlimit(libc::RLIMIT_CORE, &none);
        let mut only: libc::sigset_t = zeroed();
        libc::sigemptyset(&mut only);
        libc::sigaddset(&mut only, signal);
        libc::pthread_sigmask(libc::SIG_UNBLOCK, &only, std::ptr::null_mut());
        libc::raise(signal);
        libc::_exit(128 + signal)
    }
}

struct Served {
    listener: OwnedFd,
    pidfd: OwnedFd,
    policy: Policy,
}

impl Served {
    fn serve(self: Arc<Self>) {
        loop {
            let mut ready = libc::pollfd {
                fd: self.listener.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            if unsafe { libc::poll(&mut ready, 1, -1) } < 0 {
                if io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
                    continue;
                }
                return;
            }
            // Hung up: no thread is left under the filter.
            if ready.revents & libc::POLLIN == 0 {
                return;
            }
            // The kernel refuses a buffer that is not zeroed.
            let mut notice: libc::seccomp_notif = unsafe { zeroed() };
            let received = unsafe {
                libc::ioctl(
                    self.listener.as_raw_fd(),
                    libc::SECCOMP_IOCTL_NOTIF_RECV as _,
                    &mut notice,
                )
            };
            if received != 0 {
                match io::Error::last_os_error().raw_os_error() {
                    Some(libc::EINTR | libc::ENOENT) => continue,
                    _ => return,
                }
            }
            // A blocking connect, such as glibc's to a nameserver, holds up
            // only its own thread.
            let served = Arc::clone(&self);
            let spawned = std::thread::Builder::new()
                .stack_size(256 * 1024)
                .spawn(move || served.answer(&notice));
            if spawned.is_err() {
                self.respond(notice.id, Err(libc::EAGAIN));
            }
        }
    }

    fn answer(&self, notice: &libc::seccomp_notif) {
        if let Some(outcome) = self.connect(notice) {
            self.respond(notice.id, outcome);
        }
    }

    fn respond(&self, id: u64, outcome: Result<(), i32>) {
        let mut answer: libc::seccomp_notif_resp = unsafe { zeroed() };
        answer.id = id;
        answer.error = outcome.err().map_or(0, |errno| -errno);
        unsafe {
            libc::ioctl(
                self.listener.as_raw_fd(),
                libc::SECCOMP_IOCTL_NOTIF_SEND as _,
                &mut answer,
            )
        };
    }

    fn still_waiting(&self, id: u64) -> bool {
        let mut id = id;
        unsafe {
            libc::ioctl(
                self.listener.as_raw_fd(),
                libc::SECCOMP_IOCTL_NOTIF_ID_VALID as _,
                &mut id,
            ) == 0
        }
    }

    // `None` when the call it answers is gone.
    fn connect(&self, notice: &libc::seccomp_notif) -> Option<Result<(), i32>> {
        let errno = |error: io::Error| error.raw_os_error().unwrap_or(libc::EIO);
        let args = notice.data.args;
        // `connect(int, const struct sockaddr *, socklen_t)`: the kernel reads
        // the first and last as 32 bits.
        let fd = args[0] as i32;
        let length = args[2] as u32 as usize;
        let socket = match pidfd_getfd(&self.pidfd, fd) {
            Ok(socket) => socket,
            Err(error) => return Some(Err(errno(error))),
        };
        let domain = match socket_option(&socket, SO_DOMAIN) {
            Ok(domain) => domain,
            Err(error) => return Some(Err(errno(error))),
        };
        if length > ADDRESS_MAX {
            return Some(Err(libc::EINVAL));
        }
        let mut address = [0u8; ADDRESS_MAX];
        if let Err(error) = read_memory(notice.pid as libc::pid_t, args[1], &mut address[..length])
        {
            return Some(Err(errno(error)));
        }
        if !self.still_waiting(notice.id) {
            return None;
        }
        let address = &address[..length];
        let allowed = match domain {
            libc::AF_INET | libc::AF_INET6 => match socket_option(&socket, libc::SO_TYPE) {
                Ok(libc::SOCK_STREAM) => self.internet(address),
                Ok(_) => Err(libc::EPERM),
                Err(error) => Err(errno(error)),
            },
            libc::AF_UNIX => self.unix(address),
            libc::AF_NETLINK => Ok(()),
            _ => Err(libc::EPERM),
        };
        if let Err(errno) = allowed {
            return Some(Err(errno));
        }
        let connected = unsafe {
            libc::connect(
                socket.as_raw_fd(),
                address.as_ptr().cast(),
                length as libc::socklen_t,
            )
        };
        Some(if connected == 0 {
            Ok(())
        } else {
            Err(errno(io::Error::last_os_error()))
        })
    }

    fn internet(&self, address: &[u8]) -> Result<(), i32> {
        let family = match address {
            [a, b, ..] => u16::from_ne_bytes([*a, *b]) as i32,
            _ => return Err(libc::EINVAL),
        };
        let (ip, port) = match family {
            libc::AF_UNSPEC => return Ok(()),
            libc::AF_INET if address.len() >= size_of::<libc::sockaddr_in>() => {
                let bytes: [u8; 4] = address[4..8].try_into().unwrap();
                (IpAddr::V4(Ipv4Addr::from(bytes)), port_of(address))
            }
            // The kernel takes the 24 bytes before the scope ID (RFC 2133).
            libc::AF_INET6 if address.len() >= 24 => {
                let bytes: [u8; 16] = address[8..24].try_into().unwrap();
                (IpAddr::V6(Ipv6Addr::from(bytes)), port_of(address))
            }
            libc::AF_INET | libc::AF_INET6 => return Err(libc::EINVAL),
            _ => return Err(libc::EAFNOSUPPORT),
        };
        let own = own_addresses().map_err(|error| error.raw_os_error().unwrap_or(libc::EIO))?;
        let nameservers =
            machine::nameservers(&std::fs::read_to_string("/etc/resolv.conf").unwrap_or_default());
        let rule = Rule {
            ports: &self.policy.ports,
            nameservers: &nameservers,
            own: &own,
        };
        if rule.allows(ip, port) {
            Ok(())
        } else {
            Err(libc::EPERM)
        }
    }

    // What the child's Landlock rules would allow it, with Landlock's errors.
    fn unix(&self, address: &[u8]) -> Result<(), i32> {
        let path = address.get(2..).unwrap_or_default();
        let named = path.split(|&byte| byte == 0).next().unwrap_or_default();
        if path.first() == Some(&0) {
            return Err(libc::EPERM);
        }
        if self
            .policy
            .unix
            .iter()
            .any(|allowed| allowed.as_bytes() == named)
        {
            Ok(())
        } else {
            Err(libc::EACCES)
        }
    }
}

fn port_of(address: &[u8]) -> u16 {
    u16::from_be_bytes([address[2], address[3]])
}

// Read at each decision, so an address that appears while it runs counts.
fn own_addresses() -> io::Result<Vec<IpAddr>> {
    let mut first: *mut libc::ifaddrs = std::ptr::null_mut();
    if unsafe { libc::getifaddrs(&mut first) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let mut found = Vec::new();
    let mut each = first;
    while !each.is_null() {
        let entry = unsafe { &*each };
        if !entry.ifa_addr.is_null() {
            match unsafe { (*entry.ifa_addr).sa_family } as i32 {
                libc::AF_INET => {
                    let v4 = unsafe { &*entry.ifa_addr.cast::<libc::sockaddr_in>() };
                    found.push(IpAddr::V4(Ipv4Addr::from(u32::from_be(v4.sin_addr.s_addr))));
                }
                libc::AF_INET6 => {
                    let v6 = unsafe { &*entry.ifa_addr.cast::<libc::sockaddr_in6>() };
                    found.push(IpAddr::V6(Ipv6Addr::from(v6.sin6_addr.s6_addr)));
                }
                _ => {}
            }
        }
        each = entry.ifa_next;
    }
    unsafe { libc::freeifaddrs(first) };
    Ok(found)
}

fn socket_option(socket: &OwnedFd, name: i32) -> io::Result<i32> {
    let mut value = 0i32;
    let mut size = size_of::<i32>() as libc::socklen_t;
    let got = unsafe {
        libc::getsockopt(
            socket.as_raw_fd(),
            libc::SOL_SOCKET,
            name,
            (&mut value as *mut i32).cast(),
            &mut size,
        )
    };
    if got != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(value)
}

fn pidfd_open(pid: libc::pid_t) -> io::Result<OwnedFd> {
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { OwnedFd::from_raw_fd(fd as RawFd) })
}

fn pidfd_getfd(pidfd: &OwnedFd, fd: RawFd) -> io::Result<OwnedFd> {
    let taken = unsafe { libc::syscall(libc::SYS_pidfd_getfd, pidfd.as_raw_fd(), fd, 0) };
    if taken < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { OwnedFd::from_raw_fd(taken as RawFd) })
}

fn read_memory(pid: libc::pid_t, from: u64, into: &mut [u8]) -> io::Result<()> {
    if into.is_empty() {
        return Ok(());
    }
    let local = libc::iovec {
        iov_base: into.as_mut_ptr().cast(),
        iov_len: into.len(),
    };
    let remote = libc::iovec {
        iov_base: from as *mut libc::c_void,
        iov_len: into.len(),
    };
    let read = unsafe { libc::syscall(libc::SYS_process_vm_readv, pid, &local, 1, &remote, 1, 0) };
    if read < 0 {
        return Err(io::Error::last_os_error());
    }
    if read as usize != into.len() {
        return Err(io::Error::from_raw_os_error(libc::EFAULT));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::linux::{install_filter, Sockets};
    use std::fs::File;
    use std::io::Read;
    use std::net::{SocketAddr, TcpListener};
    use std::time::{Duration, Instant};

    const INTERNET: Sockets = Sockets {
        unix: false,
        route: false,
    };

    struct Started {
        pid: libc::pid_t,
        results: File,
        said: File,
    }

    fn pipe() -> (File, OwnedFd) {
        let mut ends = [0; 2];
        assert_eq!(unsafe { libc::pipe(ends.as_mut_ptr()) }, 0);
        unsafe { (File::from_raw_fd(ends[0]), OwnedFd::from_raw_fd(ends[1])) }
    }

    // `before` runs in the supervisor's process first, and `body` is the
    // connector, writing its answers to the descriptor it is given.
    fn start(
        supervise: bool,
        before: impl FnOnce(),
        ports: Vec<u16>,
        body: impl FnOnce(RawFd),
    ) -> Started {
        let (results, results_in) = pipe();
        let (said, said_in) = pipe();
        let pid = unsafe { libc::fork() };
        assert!(pid >= 0);
        if pid == 0 {
            drop((results, said));
            before();
            unsafe { libc::dup2(said_in.as_raw_fd(), 2) };
            let out = results_in.as_raw_fd();
            if !supervise {
                body(out);
                unsafe { libc::_exit(0) };
            }
            let failed = run(
                Policy {
                    ports,
                    unix: Vec::new(),
                },
                Child {
                    confine: || Ok(()),
                    filter: |connect| {
                        install_filter(unsafe { libc::getpid() } as u32, INTERNET, connect)
                    },
                    exec: move || -> String {
                        body(out);
                        unsafe { libc::_exit(0) }
                    },
                },
            );
            let _ = writeln!(io::stderr(), "{:?}", failed.err());
            unsafe { libc::_exit(99) };
        }
        Started { pid, results, said }
    }

    impl Started {
        fn finish(mut self) -> (i32, Vec<i32>, String) {
            let mut bytes = Vec::new();
            self.results.read_to_end(&mut bytes).unwrap();
            let mut said = String::new();
            self.said.read_to_string(&mut said).unwrap();
            let mut status = 0;
            assert_eq!(unsafe { libc::waitpid(self.pid, &mut status, 0) }, self.pid);
            let results = bytes
                .chunks(4)
                .map(|four| i32::from_ne_bytes(four.try_into().unwrap()))
                .collect();
            (status, results, said)
        }
    }

    fn put(out: RawFd, value: i32) {
        let bytes = value.to_ne_bytes();
        assert_eq!(unsafe { libc::write(out, bytes.as_ptr().cast(), 4) }, 4);
    }

    fn errno() -> i32 {
        io::Error::last_os_error().raw_os_error().unwrap()
    }

    fn sockaddr(at: SocketAddr) -> (libc::sockaddr_storage, u32) {
        let mut storage: libc::sockaddr_storage = unsafe { zeroed() };
        let length = match at {
            SocketAddr::V4(v4) => {
                let into = unsafe { &mut *(&mut storage as *mut _ as *mut libc::sockaddr_in) };
                into.sin_family = libc::AF_INET as u16;
                into.sin_port = v4.port().to_be();
                into.sin_addr.s_addr = u32::from(*v4.ip()).to_be();
                size_of::<libc::sockaddr_in>()
            }
            SocketAddr::V6(v6) => {
                let into = unsafe { &mut *(&mut storage as *mut _ as *mut libc::sockaddr_in6) };
                into.sin6_family = libc::AF_INET6 as u16;
                into.sin6_port = v6.port().to_be();
                into.sin6_addr.s6_addr = v6.ip().octets();
                size_of::<libc::sockaddr_in6>()
            }
        };
        (storage, length as u32)
    }

    // 0 once connected, or the errno.
    fn reach(at: SocketAddr, kind: i32, before: impl FnOnce(i32)) -> i32 {
        let family = if at.is_ipv4() {
            libc::AF_INET
        } else {
            libc::AF_INET6
        };
        let fd = unsafe { libc::socket(family, kind, 0) };
        if fd < 0 {
            return errno();
        }
        before(fd);
        let (address, length) = sockaddr(at);
        let made = unsafe {
            libc::connect(
                fd,
                (&address as *const libc::sockaddr_storage).cast(),
                length,
            )
        };
        let mut result = if made == 0 { 0 } else { errno() };
        if result == libc::EINPROGRESS {
            let mut ready = libc::pollfd {
                fd,
                events: libc::POLLOUT,
                revents: 0,
            };
            unsafe { libc::poll(&mut ready, 1, 5000) };
            let mut size = size_of::<i32>() as u32;
            unsafe {
                libc::getsockopt(
                    fd,
                    libc::SOL_SOCKET,
                    libc::SO_ERROR,
                    (&mut result as *mut i32).cast(),
                    &mut size,
                )
            };
        }
        unsafe { libc::close(fd) };
        result
    }

    fn own_ipv4() -> Ipv4Addr {
        own_addresses()
            .unwrap()
            .into_iter()
            .find_map(|ip| match ip {
                IpAddr::V4(v4) if !v4.is_loopback() => Some(v4),
                _ => None,
            })
            .expect("this machine has a non-loopback IPv4 address")
    }

    fn served() -> (TcpListener, u16) {
        let server = TcpListener::bind("0.0.0.0:0").unwrap();
        let port = server.local_addr().unwrap().port();
        (server, port)
    }

    fn at(ip: impl Into<IpAddr>, port: u16) -> SocketAddr {
        SocketAddr::new(ip.into(), port)
    }

    // Each way to reach this machine, on the allowed port and another.
    fn attempts(allowed: u16, other: u16) -> impl FnOnce(RawFd) {
        let own = own_ipv4();
        move |out| {
            let loopback = Ipv4Addr::LOCALHOST;
            let mapped = Ipv4Addr::LOCALHOST.to_ipv6_mapped();
            let plain = |_: i32| {};
            let nonblocking = libc::SOCK_STREAM | libc::SOCK_NONBLOCK;
            for port in [other, allowed] {
                put(out, reach(at(loopback, port), libc::SOCK_STREAM, plain));
                put(out, reach(at(own, port), libc::SOCK_STREAM, plain));
                put(
                    out,
                    reach(at(Ipv4Addr::UNSPECIFIED, port), libc::SOCK_STREAM, plain),
                );
                put(out, reach(at(mapped, port), libc::SOCK_STREAM, plain));
                put(out, reach(at(loopback, port), nonblocking, plain));
                put(
                    out,
                    reach(at(loopback, port), libc::SOCK_STREAM, |fd| {
                        let on = 1i32;
                        let set = unsafe {
                            libc::setsockopt(
                                fd,
                                libc::IPPROTO_TCP,
                                libc::TCP_FASTOPEN_CONNECT,
                                (&on as *const i32).cast(),
                                4,
                            )
                        };
                        assert_eq!(set, 0);
                    }),
                );
            }
            let udp = unsafe { libc::socket(libc::AF_INET, libc::SOCK_DGRAM, 0) };
            put(out, if udp >= 0 { 0 } else { errno() });
        }
    }

    #[test]
    fn the_supervisor_refuses_this_machine_but_the_ports_it_is_given() {
        let (_allowed_server, allowed) = served();
        let (_other_server, other) = served();
        // The witness: outside the sandbox each attempt connects.
        let (status, unsandboxed, _) =
            start(false, || {}, vec![], attempts(allowed, other)).finish();
        assert_eq!(status, 0);
        assert_eq!(unsandboxed, vec![0; 13]);
        let (status, results, said) =
            start(true, || {}, vec![allowed], attempts(allowed, other)).finish();
        assert_eq!(status, 0, "{said}");
        assert_eq!(said, "");
        let refused = libc::EPERM;
        assert_eq!(
            results,
            [vec![refused; 6], vec![0; 6], vec![refused]].concat()
        );
    }

    fn apply_filter(program: &mut [libc::sock_filter], flags: libc::c_ulong) {
        let mut filter = libc::sock_fprog {
            len: program.len() as u16,
            filter: program.as_mut_ptr(),
        };
        unsafe {
            assert_eq!(libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0), 0);
            let made = libc::syscall(
                libc::SYS_seccomp,
                1,
                flags,
                &mut filter as *mut libc::sock_fprog,
            );
            assert!(made >= 0, "{}", io::Error::last_os_error());
        }
    }

    const ALLOW: libc::sock_filter = libc::sock_filter {
        code: 0x06,
        jt: 0,
        jf: 0,
        k: 0x7fff_0000,
    };

    fn open_because(before: impl FnOnce(), why: &str) {
        let (_allowed_server, allowed) = served();
        let (_other_server, other) = served();
        let (status, results, said) =
            start(true, before, vec![allowed], attempts(allowed, other)).finish();
        assert_eq!(status, 0, "{said}");
        assert!(
            said.starts_with("sandbox: this machine stays open: "),
            "{said}"
        );
        assert!(said.contains(why), "{said}");
        // The rest of the sandbox holds.
        assert_eq!(results, [vec![0; 12], vec![libc::EPERM]].concat());
    }

    #[test]
    fn a_listener_already_in_place_leaves_this_machine_open_and_says_why() {
        open_because(
            || apply_filter(&mut [ALLOW], libc::SECCOMP_FILTER_FLAG_NEW_LISTENER),
            "another seccomp listener is in place",
        );
    }

    #[test]
    fn a_refused_pidfd_getfd_leaves_this_machine_open_and_says_why() {
        open_because(
            || {
                apply_filter(
                    &mut [
                        libc::sock_filter {
                            code: 0x20,
                            jt: 0,
                            jf: 0,
                            k: 0,
                        },
                        libc::sock_filter {
                            code: 0x15,
                            jt: 0,
                            jf: 1,
                            k: libc::SYS_pidfd_getfd as u32,
                        },
                        libc::sock_filter {
                            code: 0x06,
                            jt: 0,
                            jf: 0,
                            k: 0x0005_0000 | libc::EPERM as u32,
                        },
                        ALLOW,
                    ],
                    0,
                )
            },
            "pidfd_getfd is refused here",
        );
    }

    fn first_result(started: &mut Started) -> i32 {
        let mut four = [0u8; 4];
        started.results.read_exact(&mut four).unwrap();
        i32::from_ne_bytes(four)
    }

    fn waits(out: RawFd) {
        put(out, unsafe { libc::getpid() });
        loop {
            unsafe { libc::pause() };
        }
    }

    #[test]
    fn the_supervisor_ends_as_the_connector_ends() {
        let (status, _, _) = start(true, || {}, vec![], |_| unsafe { libc::_exit(7) }).finish();
        assert!(libc::WIFEXITED(status) && libc::WEXITSTATUS(status) == 7);
        let own_signal = |_: RawFd| unsafe {
            libc::kill(libc::getpid(), libc::SIGTERM);
        };
        let (status, _, _) = start(true, || {}, vec![], own_signal).finish();
        assert!(libc::WIFSIGNALED(status) && libc::WTERMSIG(status) == libc::SIGTERM);
        let mut started = start(true, || {}, vec![], waits);
        let connector = first_result(&mut started);
        unsafe { libc::kill(started.pid, libc::SIGUSR2) };
        let (status, _, _) = started.finish();
        assert!(libc::WIFSIGNALED(status) && libc::WTERMSIG(status) == libc::SIGUSR2);
        assert!(gone(connector));
    }

    #[test]
    fn the_connector_dies_with_its_supervisor() {
        let mut started = start(true, || {}, vec![], waits);
        let connector = first_result(&mut started);
        // The witness: it waits while its supervisor lives.
        std::thread::sleep(Duration::from_millis(200));
        assert!(!gone(connector));
        unsafe { libc::kill(started.pid, libc::SIGKILL) };
        let (status, _, _) = started.finish();
        assert!(libc::WIFSIGNALED(status) && libc::WTERMSIG(status) == libc::SIGKILL);
        let deadline = Instant::now() + Duration::from_secs(10);
        while !gone(connector) {
            assert!(
                Instant::now() < deadline,
                "process {connector} outlived its supervisor"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    // A process this test does not reap can be left a zombie.
    fn gone(pid: i32) -> bool {
        match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
            Err(_) => true,
            Ok(stat) => stat
                .rsplit(')')
                .next()
                .is_some_and(|rest| rest.trim_start().starts_with('Z')),
        }
    }
}
