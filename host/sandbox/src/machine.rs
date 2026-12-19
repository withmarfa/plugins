//! Which addresses are this machine, and which of its ports a connector may reach.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

#[derive(Debug, Clone, PartialEq)]
pub enum Reach {
    All,
    Ports(Vec<u16>),
}

pub struct Rule<'a> {
    pub ports: &'a [u16],
    pub nameservers: &'a [IpAddr],
    pub own: &'a [IpAddr],
}

impl Rule<'_> {
    pub fn allows(&self, ip: IpAddr, port: u16) -> bool {
        let ip = plain(ip);
        !on_this_machine(ip, self.own)
            || self.ports.contains(&port)
            || (port == 53 && self.nameservers.iter().any(|&server| plain(server) == ip))
    }
}

// An IPv4-mapped or IPv4-compatible address reaches the IPv4 address it holds.
fn plain(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) if v6 != Ipv6Addr::UNSPECIFIED && v6 != Ipv6Addr::LOCALHOST => {
            v6.to_ipv4().map_or(ip, IpAddr::V4)
        }
        _ => ip,
    }
}

// A link-local address of this machine counts whatever scope it names: on
// Linux 7.2, one on `eth0` named with the loopback's scope reached a listener here.
fn on_this_machine(ip: IpAddr, own: &[IpAddr]) -> bool {
    let local = match ip {
        IpAddr::V4(v4) => v4.is_loopback() || v4 == Ipv4Addr::UNSPECIFIED,
        IpAddr::V6(v6) => v6.is_loopback() || v6.is_unspecified(),
    };
    local || own.iter().any(|&address| plain(address) == ip)
}

// The `nameserver` lines of resolv.conf(5). A scope after `%` names the way out.
pub fn nameservers(resolv_conf: &str) -> Vec<IpAddr> {
    resolv_conf
        .lines()
        .filter_map(|line| {
            let mut words = line.split_whitespace();
            if words.next() != Some("nameserver") {
                return None;
            }
            let address = words.next()?;
            address.split('%').next()?.parse().ok()
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(text: &str) -> IpAddr {
        text.parse().unwrap()
    }

    const OWN: &[&str] = &["192.168.1.20", "2001:db8::20", "fe80::1c2b:3aff:fe4d:5e6f"];

    fn with(ports: &[u16], nameservers: &[&str], target: &str, port: u16) -> bool {
        let own: Vec<IpAddr> = OWN.iter().map(|text| ip(text)).collect();
        let nameservers: Vec<IpAddr> = nameservers.iter().map(|text| ip(text)).collect();
        Rule {
            ports,
            nameservers: &nameservers,
            own: &own,
        }
        .allows(ip(target), port)
    }

    #[test]
    fn every_form_of_this_machine_is_refused() {
        for target in [
            "127.0.0.1",
            "127.255.255.254",
            "0.0.0.0",
            "::1",
            "::",
            "::ffff:127.0.0.1",
            "::ffff:7f00:1",
            "::127.0.0.1",
            "::ffff:0.0.0.0",
            "192.168.1.20",
            "::ffff:192.168.1.20",
            "::192.168.1.20",
            "2001:db8::20",
            "fe80::1c2b:3aff:fe4d:5e6f",
        ] {
            assert!(!with(&[], &[], target, 8080), "{target}");
        }
    }

    #[test]
    fn other_machines_are_reached_on_every_port() {
        for target in [
            "93.184.215.14",
            "192.168.1.21",
            "10.0.0.1",
            "0.250.250.254",
            "2606:4700::6810:84e5",
            "::ffff:93.184.215.14",
            "2001:db8::21",
            "fe80::1",
            "::2",
            "::ffff:0:7f00:1",
        ] {
            for port in [53, 80, 443, 8080] {
                assert!(with(&[], &[], target, port), "{target}:{port}");
            }
        }
    }

    #[test]
    fn a_port_given_is_open_at_every_address_of_this_machine() {
        for target in [
            "127.0.0.1",
            "::1",
            "0.0.0.0",
            "::ffff:127.0.0.1",
            "192.168.1.20",
            "2001:db8::20",
        ] {
            assert!(with(&[47612, 4318], &[], target, 47612), "{target}");
            assert!(with(&[47612, 4318], &[], target, 4318), "{target}");
            assert!(!with(&[47612, 4318], &[], target, 47613), "{target}");
        }
    }

    #[test]
    fn a_nameserver_on_this_machine_is_open_on_port_53_alone() {
        let servers = ["127.0.0.53", "127.0.0.11", "::1"];
        for target in ["127.0.0.53", "::ffff:127.0.0.53", "127.0.0.11", "::1"] {
            assert!(with(&[], &servers, target, 53), "{target}");
            assert!(!with(&[], &servers, target, 54), "{target}");
        }
        assert!(!with(&[], &servers, "127.0.0.1", 53));
        assert!(!with(&[], &servers, "192.168.1.20", 53));
    }

    #[test]
    fn nameservers_are_read_as_glibc_reads_them() {
        let text = "# nameserver 127.0.0.2\n\
            search lan\n\
            nameserver 127.0.0.53\n\
            nameserver\t::1\n\
            nameserver fe80::1%eth0\n\
            nameserver not-an-address\n\
            options edns0 trust-ad\n\
            ;nameserver 127.0.0.3\n";
        assert_eq!(
            nameservers(text),
            vec![ip("127.0.0.53"), ip("::1"), ip("fe80::1")]
        );
        assert!(nameservers("").is_empty());
    }
}
