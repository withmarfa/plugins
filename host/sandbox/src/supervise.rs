//! Runs the connector as a child whose every `connect` and `bind` this process decides.
//!
//! It takes the child's socket and a copy of the address, decides on that copy
//! and makes the call itself, so the child cannot change either after the
//! check. Where the kernel or a container refuses this, `connect` and `bind`
//! stay open, the rest of the sandbox holds, and this process says why on stderr.

use crate::machine::{self, Rule};
use crate::Failure;
use std::io::{self, Write};
use std::mem::{size_of, zeroed};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

// What the filter does with `connect` and `bind`, which name an address in memory.
pub enum Addressed {
    Allow,
    Notify,
}

pub struct Policy {
    pub ports: Vec<u16>,
    // The pathname Unix sockets the child's Landlock rules allow.
    pub unix: Vec<&'static str>,
    pub resolv_conf: PathBuf,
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
// glibc's default `timeout` for a nameserver (resolv.conf(5)). Its TCP path
// connects with no limit of its own, so a nameserver that drops TCP would hold
// each lookup for the kernel's whole SYN retry before it asks the next.
const NAMESERVER_WAIT: Duration = Duration::from_secs(5);
// Linux numbers the loopback device 1 in every network namespace (`LOOPBACK_IFINDEX`).
const LOOPBACK: u32 = 1;
// The size of `struct rtmsg` (linux/rtnetlink.h).
const RTMSG: usize = 12;
const RTA_IP_PROTO: u16 = 27;
const RTA_DPORT: u16 = 29;

// A value the parent reads back from the child's copy of its memory.
static WITNESS: AtomicU64 = AtomicU64::new(0x6d61_7266_612d_7362);

/// Returns only a failure from before the fork. Otherwise this process ends as
/// the child ends, with its exit code or by its signal.
pub fn run<C, F, E>(policy: Policy, child: Child<C, F, E>) -> Result<(), Failure>
where
    C: FnOnce() -> Result<(), Failure>,
    F: Fn(Addressed) -> Result<Option<OwnedFd>, io::Error>,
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
    let supervised = match supervise_or_say(pid, &ours, held) {
        Ok(supervised) => supervised,
        Err(failure) => {
            unsafe {
                libc::kill(pid, libc::SIGKILL);
                libc::waitpid(pid, std::ptr::null_mut(), 0);
            }
            return Err(failure);
        }
    };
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
    F: Fn(Addressed) -> Result<Option<OwnedFd>, io::Error>,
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
        match (child.filter)(Addressed::Notify) {
            Ok(Some(listener)) => Message::Listener(listener),
            Ok(None) => return "the seccomp filter gave no listener".to_string().into(),
            Err(error) => match listener_refused(&error) {
                Some(why) => match (child.filter)(Addressed::Allow) {
                    Ok(_) => Message::Open(why),
                    Err(error) => {
                        return Failure::of("could not install the seccomp filter", error)
                    }
                },
                None => return Failure::of("could not install the seccomp filter", error),
            },
        }
    } else {
        if let Err(error) = (child.filter)(Addressed::Allow) {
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

enum Unchecked {
    Open(String),
    Failed(Failure),
}

// Says 'S' once the child's sockets and memory can be read from here, and
// returns the listener the child then sends; otherwise says why on stderr.
fn supervise_or_say(
    pid: libc::pid_t,
    socket: &OwnedFd,
    held: RawFd,
) -> Result<Option<(OwnedFd, OwnedFd)>, Failure> {
    let check = match reachable(pid, held) {
        Err(Unchecked::Failed(failure)) => return Err(failure),
        Err(Unchecked::Open(why)) => Err(why),
        Ok(pidfd) => Ok(pidfd),
    };
    let word: &[u8] = if check.is_ok() { b"S" } else { b"D" };
    if unsafe { libc::write(socket.as_raw_fd(), word.as_ptr().cast(), 1) } != 1 {
        return Ok(None);
    }
    let why = match (check, receive(socket)) {
        (Ok(pidfd), Some(Message::Listener(listener))) => return Ok(Some((listener, pidfd))),
        (Err(why), _) | (Ok(_), Some(Message::Open(why))) => why,
        // The child failed, and says why itself.
        (Ok(_), None) => return Ok(None),
    };
    let _ = writeln!(io::stderr(), "sandbox: {why}");
    Ok(None)
}

fn reachable(pid: libc::pid_t, held: RawFd) -> Result<OwnedFd, Unchecked> {
    let pidfd = pidfd_open(pid).map_err(|error| refused("pidfd_open", error))?;
    pidfd_getfd(&pidfd, held).map_err(|error| refused("pidfd_getfd", error))?;
    let mut copy = [0u8; 8];
    read_memory(pid, WITNESS.as_ptr() as u64, &mut copy)
        .map_err(|error| refused("process_vm_readv", error))?;
    if u64::from_ne_bytes(copy) != WITNESS.load(Ordering::Relaxed) {
        return Err(Unchecked::Open(format!(
            "{OPEN_NOTE}: process_vm_readv read memory that is not the connector's"
        )));
    }
    Ok(pidfd)
}

// Only a refusal leaves this machine open. Any other error, such as a lack of
// memory, processes or descriptors, stops the start, and the host tries again.
fn refused(call: &str, error: io::Error) -> Unchecked {
    match error.raw_os_error() {
        Some(libc::ENOSYS | libc::EPERM | libc::EACCES) => Unchecked::Open(format!(
            "{OPEN_NOTE}: {call} is refused here ({error}), as a container's seccomp profile, \
             Yama's ptrace_scope or a security module can do. In Docker, add --cap-add SYS_PTRACE, \
             or use a seccomp profile that is Docker's default plus pidfd_getfd"
        )),
        _ => {
            Unchecked::Failed(format!("could not supervise the connector: {call}: {error}").into())
        }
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
        let outcome = match self.call(notice) {
            Ok(Some(call)) if notice.data.nr == libc::SYS_bind as i32 => call.bind(),
            Ok(Some(call)) => self.connect(&call),
            Ok(None) => return,
            Err(errno) => Err(errno),
        };
        self.respond(notice.id, outcome);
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

    // The socket and a copy of the address that `connect` or `bind` names,
    // `(int, const struct sockaddr *, socklen_t)`, or `None` when the call is gone.
    fn call(&self, notice: &libc::seccomp_notif) -> Result<Option<Call>, i32> {
        let args = notice.data.args;
        // The kernel reads the first and last arguments as 32 bits.
        let fd = args[0] as i32;
        let length = args[2] as u32 as usize;
        let socket = pidfd_getfd(&self.pidfd, fd).map_err(errno)?;
        let domain = socket_option(&socket, SO_DOMAIN).map_err(errno)?;
        if length > ADDRESS_MAX {
            return Err(libc::EINVAL);
        }
        let mut address = [0u8; ADDRESS_MAX];
        read_memory(notice.pid as libc::pid_t, args[1], &mut address[..length]).map_err(errno)?;
        if !self.still_waiting(notice.id) {
            return Ok(None);
        }
        Ok(Some(Call {
            socket,
            domain,
            address,
            length,
        }))
    }

    fn connect(&self, call: &Call) -> Result<(), i32> {
        let address = call.address();
        let wait = match call.domain {
            libc::AF_INET | libc::AF_INET6 => match socket_option(&call.socket, libc::SO_TYPE) {
                Ok(libc::SOCK_STREAM) => self.internet(&call.socket, address)?,
                Ok(_) => return Err(libc::EPERM),
                Err(error) => return Err(errno(error)),
            },
            libc::AF_UNIX => self.unix(address).map(|()| None)?,
            libc::AF_NETLINK => None,
            _ => return Err(libc::EPERM),
        };
        connect_within(&call.socket, address, wait)
    }

    // How long a blocking connect may wait, once allowed.
    fn internet(&self, socket: &OwnedFd, address: &[u8]) -> Result<Option<Duration>, i32> {
        let family = match address {
            [a, b, ..] => u16::from_ne_bytes([*a, *b]) as i32,
            _ => return Err(libc::EINVAL),
        };
        let (ip, port, scope) = match family {
            libc::AF_UNSPEC => return Ok(None),
            libc::AF_INET if address.len() >= size_of::<libc::sockaddr_in>() => {
                let bytes: [u8; 4] = address[4..8].try_into().unwrap();
                (IpAddr::V4(Ipv4Addr::from(bytes)), port_of(address), 0)
            }
            // The kernel takes the 24 bytes before the scope ID (RFC 2133).
            libc::AF_INET6 if address.len() >= 24 => {
                let bytes: [u8; 16] = address[8..24].try_into().unwrap();
                let scope = address
                    .get(24..28)
                    .map_or(0, |four| u32::from_ne_bytes(four.try_into().unwrap()));
                (IpAddr::V6(Ipv6Addr::from(bytes)), port_of(address), scope)
            }
            libc::AF_INET | libc::AF_INET6 => return Err(libc::EINVAL),
            _ => return Err(libc::EAFNOSUPPORT),
        };
        let resolv_conf = std::fs::read_to_string(&self.policy.resolv_conf).unwrap_or_default();
        let nameservers = machine::nameservers(&resolv_conf);
        let rule = Rule {
            ports: &self.policy.ports,
            nameservers: &nameservers,
        };
        let here = |ip| routed_here(socket, ip, port, scope).map_err(errno);
        if !rule.allows(ip, port, here)? {
            return Err(libc::EPERM);
        }
        Ok(rule.is_nameserver(ip).then_some(NAMESERVER_WAIT))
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

struct Call {
    socket: OwnedFd,
    domain: i32,
    address: [u8; ADDRESS_MAX],
    length: usize,
}

impl Call {
    fn address(&self) -> &[u8] {
        &self.address[..self.length]
    }

    // A connector accepts no connection, so it binds only a route netlink
    // socket, as glibc does before it reads this machine's addresses.
    fn bind(&self) -> Result<(), i32> {
        if self.domain != libc::AF_NETLINK {
            return Err(libc::EPERM);
        }
        let address = self.address();
        let bound = unsafe {
            libc::bind(
                self.socket.as_raw_fd(),
                address.as_ptr().cast(),
                address.len() as libc::socklen_t,
            )
        };
        if bound == 0 {
            Ok(())
        } else {
            Err(errno(io::Error::last_os_error()))
        }
    }
}

fn errno(error: io::Error) -> i32 {
    error.raw_os_error().unwrap_or(libc::EIO)
}

fn port_of(address: &[u8]) -> u16 {
    u16::from_be_bytes([address[2], address[3]])
}

fn connect_within(socket: &OwnedFd, address: &[u8], wait: Option<Duration>) -> Result<(), i32> {
    let fd = socket.as_raw_fd();
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 {
        return Err(errno(io::Error::last_os_error()));
    }
    let Some(wait) = wait.filter(|_| flags & libc::O_NONBLOCK == 0) else {
        return connect_to(fd, address);
    };
    // The connector's descriptor shares these flags, so they are set back.
    if unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(errno(io::Error::last_os_error()));
    }
    let outcome = match connect_to(fd, address) {
        Err(libc::EINPROGRESS) => connected_within(socket, wait),
        other => other,
    };
    unsafe { libc::fcntl(fd, libc::F_SETFL, flags) };
    outcome
}

fn connect_to(fd: RawFd, address: &[u8]) -> Result<(), i32> {
    let connected = unsafe {
        libc::connect(
            fd,
            address.as_ptr().cast(),
            address.len() as libc::socklen_t,
        )
    };
    if connected == 0 {
        Ok(())
    } else {
        Err(errno(io::Error::last_os_error()))
    }
}

fn connected_within(socket: &OwnedFd, wait: Duration) -> Result<(), i32> {
    let mut ready = libc::pollfd {
        fd: socket.as_raw_fd(),
        events: libc::POLLOUT,
        revents: 0,
    };
    let polled = unsafe { libc::poll(&mut ready, 1, wait.as_millis() as i32) };
    if polled < 0 {
        return Err(errno(io::Error::last_os_error()));
    }
    if polled == 0 {
        // Ends the attempt, so the socket can connect again.
        let unspecified = libc::sockaddr {
            sa_family: libc::AF_UNSPEC as libc::sa_family_t,
            sa_data: [0; 14],
        };
        unsafe {
            libc::connect(
                socket.as_raw_fd(),
                &unspecified,
                size_of::<libc::sockaddr>() as libc::socklen_t,
            )
        };
        return Err(libc::ETIMEDOUT);
    }
    match socket_option(socket, libc::SO_ERROR) {
        Ok(0) => Ok(()),
        Ok(error) => Err(error),
        Err(error) => Err(errno(error)),
    }
}

// Whether the kernel delivers to this machine a connection from `socket`:
// a local route, or one out of the loopback device. Asked at each decision,
// so an address or route added while the connector runs counts.
fn routed_here(socket: &OwnedFd, ip: IpAddr, port: u16, scope: u32) -> io::Result<bool> {
    let bound = socket_option(socket, libc::SO_BINDTOIFINDEX)? as u32;
    let mark = socket_option(socket, libc::SO_MARK)? as u32;
    let (family, destination) = match ip {
        IpAddr::V4(v4) => (libc::AF_INET, v4.octets().to_vec()),
        IpAddr::V6(v6) => (libc::AF_INET6, v6.octets().to_vec()),
    };
    // A link-local address's scope binds the socket to that interface.
    let link_local = matches!(ip, IpAddr::V6(v6) if v6.is_unicast_link_local());
    let out = if link_local && scope != 0 {
        scope
    } else {
        bound
    };
    let mut route = vec![family as u8, (destination.len() * 8) as u8];
    route.resize(RTMSG, 0);
    attribute(&mut route, libc::RTA_DST, &destination);
    if out != 0 {
        attribute(&mut route, libc::RTA_OIF, &out.to_ne_bytes());
    }
    if mark != 0 {
        attribute(&mut route, libc::RTA_MARK, &mark.to_ne_bytes());
    }
    attribute(&mut route, RTA_IP_PROTO, &[libc::IPPROTO_TCP as u8]);
    attribute(&mut route, RTA_DPORT, &port.to_be_bytes());
    let mut reply = [0u8; 4096];
    let reply = netlink(libc::RTM_GETROUTE, 0, &route, &mut reply)?;
    let header = size_of::<libc::nlmsghdr>();
    if u16::from_ne_bytes([reply[4], reply[5]]) != libc::RTM_NEWROUTE
        || reply.len() < header + RTMSG
    {
        return Err(io::Error::from_raw_os_error(libc::EIO));
    }
    let local = reply[header + 7] == libc::RTN_LOCAL;
    let mut device = None;
    let mut at = header + RTMSG;
    while let Some(head) = reply.get(at..at + 4) {
        let length = u16::from_ne_bytes([head[0], head[1]]) as usize;
        let kind = u16::from_ne_bytes([head[2], head[3]]);
        if length < 4 {
            break;
        }
        if kind == libc::RTA_OIF {
            device = reply
                .get(at + 4..at + 8)
                .map(|four| u32::from_ne_bytes(four.try_into().unwrap()));
        }
        at += (length + 3) & !3;
    }
    Ok(local || device == Some(LOOPBACK))
}

fn attribute(into: &mut Vec<u8>, kind: u16, value: &[u8]) {
    let length = 4 + value.len();
    into.extend_from_slice(&(length as u16).to_ne_bytes());
    into.extend_from_slice(&kind.to_ne_bytes());
    into.extend_from_slice(value);
    into.resize((into.len() + 3) & !3, 0);
}

// Sends one request to the kernel on a route netlink socket of its own, and
// returns its one reply, or the error the kernel answered with.
fn netlink<'a>(kind: u16, flags: i32, body: &[u8], reply: &'a mut [u8]) -> io::Result<&'a [u8]> {
    let fd = unsafe {
        libc::socket(
            libc::AF_NETLINK,
            libc::SOCK_RAW | libc::SOCK_CLOEXEC,
            libc::NETLINK_ROUTE,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let socket = unsafe { OwnedFd::from_raw_fd(fd) };
    let header = size_of::<libc::nlmsghdr>();
    let mut request = Vec::with_capacity(header + body.len());
    request.extend_from_slice(&((header + body.len()) as u32).to_ne_bytes());
    request.extend_from_slice(&kind.to_ne_bytes());
    request.extend_from_slice(&((libc::NLM_F_REQUEST | flags) as u16).to_ne_bytes());
    request.extend_from_slice(&[0; 8]);
    request.extend_from_slice(body);
    let sent = unsafe {
        libc::send(
            socket.as_raw_fd(),
            request.as_ptr().cast(),
            request.len(),
            0,
        )
    };
    if sent < 0 {
        return Err(io::Error::last_os_error());
    }
    let got = unsafe {
        libc::recv(
            socket.as_raw_fd(),
            reply.as_mut_ptr().cast(),
            reply.len(),
            0,
        )
    };
    if got < 0 {
        return Err(io::Error::last_os_error());
    }
    let reply = &reply[..got as usize];
    if reply.len() < header + 4 {
        return Err(io::Error::from_raw_os_error(libc::EIO));
    }
    if u16::from_ne_bytes([reply[4], reply[5]]) == libc::NLMSG_ERROR as u16 {
        let code = i32::from_ne_bytes(reply[header..header + 4].try_into().unwrap());
        if code != 0 {
            return Err(io::Error::from_raw_os_error(-code));
        }
    }
    Ok(reply)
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
    use std::net::{SocketAddr, TcpListener, UdpSocket};
    use std::time::Instant;

    const INTERNET: Sockets = Sockets {
        unix: false,
        route: false,
    };

    struct Setup {
        supervise: bool,
        sockets: Sockets,
        ports: Vec<u16>,
        resolv_conf: PathBuf,
    }

    impl Setup {
        fn supervised(ports: Vec<u16>) -> Self {
            Self {
                supervise: true,
                sockets: INTERNET,
                ports,
                resolv_conf: PathBuf::from("/etc/resolv.conf"),
            }
        }

        fn outside() -> Self {
            Self {
                supervise: false,
                ..Self::supervised(Vec::new())
            }
        }
    }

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
    fn start(setup: Setup, before: impl FnOnce(), body: impl FnOnce(RawFd)) -> Started {
        let (results, results_in) = pipe();
        let (said, said_in) = pipe();
        let pid = unsafe { libc::fork() };
        assert!(pid >= 0);
        if pid == 0 {
            drop((results, said));
            before();
            unsafe { libc::dup2(said_in.as_raw_fd(), 2) };
            let out = results_in.as_raw_fd();
            if !setup.supervise {
                body(out);
                unsafe { libc::_exit(0) };
            }
            let sockets = setup.sockets;
            let failed = run(
                Policy {
                    ports: setup.ports,
                    unix: Vec::new(),
                    resolv_conf: setup.resolv_conf,
                },
                Child {
                    confine: || Ok(()),
                    filter: |addressed| {
                        install_filter(unsafe { libc::getpid() } as u32, sockets, addressed)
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

    // The address this machine sends from on its way out. A UDP socket's
    // `connect` only chooses a route, so it sends nothing.
    fn own_ipv4() -> Ipv4Addr {
        let probe = UdpSocket::bind("0.0.0.0:0").unwrap();
        probe.connect("192.0.2.1:9").unwrap();
        match probe.local_addr().unwrap().ip() {
            IpAddr::V4(v4) => v4,
            IpAddr::V6(_) => unreachable!(),
        }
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
            start(Setup::outside(), || {}, attempts(allowed, other)).finish();
        assert_eq!(status, 0);
        assert_eq!(unsandboxed, vec![0; 13]);
        let (status, results, said) = start(
            Setup::supervised(vec![allowed]),
            || {},
            attempts(allowed, other),
        )
        .finish();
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
        let (status, results, said) = start(
            Setup::supervised(vec![allowed]),
            before,
            attempts(allowed, other),
        )
        .finish();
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

    // A filter that answers `pidfd_getfd` with `errno`.
    fn pidfd_getfd_answers(errno: i32) {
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
                    k: 0x0005_0000 | errno as u32,
                },
                ALLOW,
            ],
            0,
        )
    }

    #[test]
    fn a_refused_pidfd_getfd_leaves_this_machine_open_and_says_how_to_fix_it() {
        for errno in [libc::EPERM, libc::EACCES, libc::ENOSYS] {
            open_because(|| pidfd_getfd_answers(errno), "pidfd_getfd is refused here");
        }
        open_because(
            || pidfd_getfd_answers(libc::EPERM),
            "In Docker, add --cap-add SYS_PTRACE, or use a seccomp profile that is Docker's default plus pidfd_getfd",
        );
    }

    #[test]
    fn any_other_failure_to_supervise_stops_the_start() {
        let (status, results, said) = start(
            Setup::supervised(Vec::new()),
            || pidfd_getfd_answers(libc::ENOMEM),
            |out| put(out, 0),
        )
        .finish();
        // `run` returned its failure, which the test's stand-in for `main` says.
        assert!(
            libc::WIFEXITED(status) && libc::WEXITSTATUS(status) == 99,
            "{said}"
        );
        assert!(results.is_empty(), "the connector ran");
        let lack = io::Error::from_raw_os_error(libc::ENOMEM).to_string();
        assert!(
            said.contains("pidfd_getfd") && said.contains(&lack),
            "{said}"
        );
        assert!(!said.contains(OPEN_NOTE), "{said}");
    }

    fn outcome(made: i32) -> i32 {
        if made >= 0 {
            0
        } else {
            errno()
        }
    }

    fn bind_to(fd: i32, address: &libc::sockaddr_storage, length: u32) -> i32 {
        unsafe {
            libc::bind(
                fd,
                (address as *const libc::sockaddr_storage).cast(),
                length,
            )
        }
    }

    // Each way a connector could take a connection from this machine.
    fn takes(out: RawFd) {
        let kind = libc::SOCK_STREAM | libc::SOCK_NONBLOCK;
        let tcp = unsafe { libc::socket(libc::AF_INET, kind, 0) };
        let (address, length) = sockaddr(at(Ipv4Addr::LOCALHOST, 0));
        put(out, outcome(bind_to(tcp, &address, length)));
        put(out, outcome(unsafe { libc::listen(tcp, 1) }));
        let mut bound: libc::sockaddr_in = unsafe { zeroed() };
        let mut size = size_of::<libc::sockaddr_in>() as u32;
        unsafe {
            libc::getsockname(
                tcp,
                (&mut bound as *mut libc::sockaddr_in).cast(),
                &mut size,
            )
        };
        let port = u16::from_be(bound.sin_port);
        put(
            out,
            reach(at(Ipv4Addr::LOCALHOST, port), libc::SOCK_STREAM, |_| {}),
        );
        let accepted = unsafe { libc::accept4(tcp, std::ptr::null_mut(), std::ptr::null_mut(), 0) };
        put(out, outcome(accepted));
        let unix = unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_DGRAM, 0) };
        let mut named: libc::sockaddr_un = unsafe { zeroed() };
        named.sun_family = libc::AF_UNIX as u16;
        let name = format!("marfa-{}", unsafe { libc::getpid() });
        for (into, byte) in named.sun_path[1..].iter_mut().zip(name.bytes()) {
            *into = byte as libc::c_char;
        }
        let length = (size_of::<libc::sa_family_t>() + 1 + name.len()) as u32;
        let bound =
            unsafe { libc::bind(unix, (&named as *const libc::sockaddr_un).cast(), length) };
        put(out, outcome(bound));
        let route = unsafe { libc::socket(libc::AF_NETLINK, libc::SOCK_RAW, libc::NETLINK_ROUTE) };
        let mut kernel: libc::sockaddr_nl = unsafe { zeroed() };
        kernel.nl_family = libc::AF_NETLINK as u16;
        let bound = unsafe {
            libc::bind(
                route,
                (&kernel as *const libc::sockaddr_nl).cast(),
                size_of::<libc::sockaddr_nl>() as u32,
            )
        };
        put(out, outcome(bound));
    }

    #[test]
    fn a_connector_takes_no_connection_and_binds_only_a_route_socket() {
        // The witness: outside the sandbox each takes a connection or binds.
        let (status, outside, _) = start(Setup::outside(), || {}, takes).finish();
        assert_eq!(status, 0);
        assert_eq!(outside, vec![0; 6]);
        let setup = Setup {
            sockets: Sockets {
                unix: true,
                route: true,
            },
            ..Setup::supervised(Vec::new())
        };
        let (status, results, said) = start(setup, || {}, takes).finish();
        assert_eq!(status, 0, "{said}");
        assert_eq!(said, "");
        assert_eq!(results, [vec![libc::EPERM; 5], vec![0]].concat());
    }

    // A listener whose queue is full, so the kernel drops each further SYN
    // without an answer, as a nameserver that drops TCP does.
    fn dropping() -> (TcpListener, std::net::TcpStream, u16) {
        let fd = unsafe { libc::socket(libc::AF_INET, libc::SOCK_STREAM, 0) };
        let (address, length) = sockaddr(at(Ipv4Addr::LOCALHOST, 0));
        assert_eq!(bind_to(fd, &address, length), 0);
        assert_eq!(unsafe { libc::listen(fd, 0) }, 0);
        let listener = unsafe { TcpListener::from_raw_fd(fd) };
        let port = listener.local_addr().unwrap().port();
        let queued = std::net::TcpStream::connect(at(Ipv4Addr::LOCALHOST, port)).unwrap();
        (listener, queued, port)
    }

    extern "C" fn interrupt(_: i32) {}

    // Interrupts the call `connect` makes with a signal once `wait` has passed.
    fn interrupted_after(wait: Duration, connect: impl FnOnce() -> i32) -> i32 {
        let (pid, thread) = unsafe { (libc::getpid(), libc::gettid()) };
        unsafe {
            let mut action: libc::sigaction = zeroed();
            action.sa_sigaction = interrupt as *const () as usize;
            libc::sigaction(libc::SIGALRM, &action, std::ptr::null_mut());
        }
        std::thread::spawn(move || {
            std::thread::sleep(wait);
            unsafe { libc::syscall(libc::SYS_tgkill, pid, thread, libc::SIGALRM) };
        });
        connect()
    }

    #[test]
    fn a_nameserver_that_drops_the_connection_gives_way_to_the_next() {
        let (_dropping, _queued, silent) = dropping();
        let (_working, working) = served();
        let longer = NAMESERVER_WAIT + Duration::from_secs(3);
        let tries = move |out: RawFd| {
            let blocking = |port| reach(at(Ipv4Addr::LOCALHOST, port), libc::SOCK_STREAM, |_| {});
            put(out, interrupted_after(longer, || blocking(silent)));
            put(out, blocking(working));
        };
        let resolv_conf = std::env::temp_dir().join(format!("marfa-resolv-{}", std::process::id()));
        std::fs::write(&resolv_conf, "nameserver 127.0.0.1\n").unwrap();
        let setup = Setup {
            resolv_conf: resolv_conf.clone(),
            ..Setup::supervised(vec![silent, working])
        };
        let supervised = start(setup, || {}, tries);
        // The witness: outside the sandbox the connect is still waiting when interrupted.
        let (status, outside, _) = start(Setup::outside(), || {}, tries).finish();
        assert_eq!((status, outside), (0, vec![libc::EINTR, 0]));
        let (status, results, said) = supervised.finish();
        assert_eq!(status, 0, "{said}");
        assert_eq!(results, vec![libc::ETIMEDOUT, 0]);
        let _ = std::fs::remove_file(resolv_conf);
    }

    // Runs `body` in a network namespace of its own, with a route that makes
    // each of these prefixes this machine though no interface has its addresses.
    fn with_local_routes(prefixes: &[(IpAddr, u8)], body: impl FnOnce() -> bool) -> bool {
        let child = unsafe { libc::fork() };
        assert!(child >= 0);
        if child == 0 {
            let ok = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                enter_network_namespace();
                for &(prefix, length) in prefixes {
                    add_local_route(prefix, length);
                }
                body()
            }));
            unsafe { libc::_exit(if matches!(ok, Ok(true)) { 0 } else { 1 }) };
        }
        let mut status = 0;
        assert_eq!(unsafe { libc::waitpid(child, &mut status, 0) }, child);
        libc::WIFEXITED(status) && libc::WEXITSTATUS(status) == 0
    }

    fn enter_network_namespace() {
        let (uid, gid) = unsafe { (libc::getuid(), libc::getgid()) };
        let made = unsafe { libc::unshare(libc::CLONE_NEWUSER | libc::CLONE_NEWNET) };
        assert_eq!(
            made,
            0,
            "no network namespace: {}",
            io::Error::last_os_error()
        );
        std::fs::write("/proc/self/setgroups", "deny").unwrap();
        std::fs::write("/proc/self/uid_map", format!("0 {uid} 1")).unwrap();
        std::fs::write("/proc/self/gid_map", format!("0 {gid} 1")).unwrap();
        let fd = unsafe { libc::socket(libc::AF_INET, libc::SOCK_DGRAM, 0) };
        let mut request: libc::ifreq = unsafe { zeroed() };
        request.ifr_name[0] = b'l' as libc::c_char;
        request.ifr_name[1] = b'o' as libc::c_char;
        request.ifr_ifru.ifru_flags = libc::IFF_UP as libc::c_short;
        assert_eq!(unsafe { libc::ioctl(fd, libc::SIOCSIFFLAGS, &request) }, 0);
        unsafe { libc::close(fd) };
    }

    fn add_local_route(prefix: IpAddr, length: u8) {
        let (family, destination) = match prefix {
            IpAddr::V4(v4) => (libc::AF_INET, v4.octets().to_vec()),
            IpAddr::V6(v6) => (libc::AF_INET6, v6.octets().to_vec()),
        };
        let mut route = vec![
            family as u8,
            length,
            0,
            0,
            libc::RT_TABLE_LOCAL,
            libc::RTPROT_BOOT,
            libc::RT_SCOPE_HOST,
            libc::RTN_LOCAL,
        ];
        route.resize(RTMSG, 0);
        attribute(&mut route, libc::RTA_DST, &destination);
        attribute(&mut route, libc::RTA_OIF, &LOOPBACK.to_ne_bytes());
        let flags = libc::NLM_F_CREATE | libc::NLM_F_EXCL | libc::NLM_F_ACK;
        netlink(libc::RTM_NEWROUTE, flags, &route, &mut [0; 1024]).unwrap();
    }

    #[test]
    fn an_address_in_a_local_route_is_this_machine() {
        let v4: IpAddr = "198.51.100.0".parse().unwrap();
        let v6: IpAddr = "2001:db8:99::".parse().unwrap();
        let routed = with_local_routes(&[(v4, 24), (v6, 64)], || {
            let server = TcpListener::bind("[::]:0").unwrap();
            let port = server.local_addr().unwrap().port();
            let tries = move |out: RawFd| {
                for target in ["198.51.100.7", "2001:db8:99::7"] {
                    let ip: IpAddr = target.parse().unwrap();
                    put(out, reach(at(ip, port), libc::SOCK_STREAM, |_| {}));
                }
            };
            // The witness: no interface has these addresses, yet each connects.
            let (status, outside, _) = start(Setup::outside(), || {}, tries).finish();
            assert_eq!((status, outside), (0, vec![0, 0]));
            let (status, results, said) =
                start(Setup::supervised(Vec::new()), || {}, tries).finish();
            assert_eq!(status, 0, "{said}");
            assert_eq!(said, "");
            assert_eq!(results, vec![libc::EPERM, libc::EPERM]);
            true
        });
        assert!(routed);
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
        let none = || Setup::supervised(Vec::new());
        let (status, _, _) = start(none(), || {}, |_| unsafe { libc::_exit(7) }).finish();
        assert!(libc::WIFEXITED(status) && libc::WEXITSTATUS(status) == 7);
        let own_signal = |_: RawFd| unsafe {
            libc::kill(libc::getpid(), libc::SIGTERM);
        };
        let (status, _, _) = start(none(), || {}, own_signal).finish();
        assert!(libc::WIFSIGNALED(status) && libc::WTERMSIG(status) == libc::SIGTERM);
        let mut started = start(none(), || {}, waits);
        let connector = first_result(&mut started);
        unsafe { libc::kill(started.pid, libc::SIGUSR2) };
        let (status, _, _) = started.finish();
        assert!(libc::WIFSIGNALED(status) && libc::WTERMSIG(status) == libc::SIGUSR2);
        assert!(gone(connector));
    }

    #[test]
    fn the_connector_dies_with_its_supervisor() {
        let mut started = start(Setup::supervised(Vec::new()), || {}, waits);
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
