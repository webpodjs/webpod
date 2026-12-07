//! Destination policy (docs/design/relay-protocol.md §5): which addresses and ports a relay or CORS
//! proxy may connect to. Apply it to every resolved address, and connect to the address checked.

use alloc::string::String;
use alloc::vec::Vec;
use core::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// Why a destination was refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Denial {
    PrivateAddress,
    BlockedPort,
    NotAllowed,
}

/// IPv4 ranges never reachable through a relay unless the operator allows private destinations.
const DENIED_V4: &[(Ipv4Addr, u8)] = &[
    (Ipv4Addr::new(0, 0, 0, 0), 8),
    (Ipv4Addr::new(10, 0, 0, 0), 8),
    (Ipv4Addr::new(100, 64, 0, 0), 10),
    (Ipv4Addr::new(127, 0, 0, 0), 8),
    (Ipv4Addr::new(169, 254, 0, 0), 16),
    (Ipv4Addr::new(172, 16, 0, 0), 12),
    (Ipv4Addr::new(192, 0, 0, 0), 24),
    (Ipv4Addr::new(192, 0, 2, 0), 24),
    (Ipv4Addr::new(192, 168, 0, 0), 16),
    (Ipv4Addr::new(198, 18, 0, 0), 15),
    (Ipv4Addr::new(198, 51, 100, 0), 24),
    (Ipv4Addr::new(203, 0, 113, 0), 24),
    (Ipv4Addr::new(224, 0, 0, 0), 4),
    (Ipv4Addr::new(240, 0, 0, 0), 4),
];

fn in_v4(ip: Ipv4Addr, net: Ipv4Addr, len: u8) -> bool {
    let mask = if len == 0 {
        0
    } else {
        u32::MAX << (32 - u32::from(len))
    };
    u32::from(ip) & mask == u32::from(net) & mask
}

/// Whether `ip` is a private, loopback, link-local, metadata, multicast, documentation or
/// otherwise non-public address.
pub fn is_non_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => DENIED_V4.iter().any(|(n, l)| in_v4(v4, *n, *l)),
        IpAddr::V6(v6) => {
            if let Some(v4) = embedded_v4(v6) {
                return is_non_public(IpAddr::V4(v4));
            }
            let s = v6.segments();
            v6.is_unspecified()
                || v6.is_loopback()
                || (s[0] & 0xfe00) == 0xfc00 // unique local fc00::/7
                || (s[0] & 0xffc0) == 0xfe80 // link-local fe80::/10
                || (s[0] & 0xff00) == 0xff00 // multicast
                || (s[0] == 0x2001 && s[1] == 0x0db8) // documentation
        }
    }
}

/// IPv4 address carried by IPv4-mapped, IPv4-compatible or NAT64 (64:ff9b::/96) IPv6 forms.
fn embedded_v4(v6: Ipv6Addr) -> Option<Ipv4Addr> {
    if let Some(v4) = v6.to_ipv4_mapped() {
        return Some(v4);
    }
    let s = v6.segments();
    let tail = Ipv4Addr::new((s[6] >> 8) as u8, s[6] as u8, (s[7] >> 8) as u8, s[7] as u8);
    if s[..6] == [0, 0, 0, 0, 0, 0] && !v6.is_unspecified() && !v6.is_loopback() {
        return Some(tail);
    }
    if s[0] == 0x0064 && s[1] == 0xff9b && s[2..6] == [0, 0, 0, 0] {
        return Some(tail);
    }
    None
}

/// A pattern in a token's `allow` claim: `host:port`, where host is a name, `*.suffix`, `*`, an
/// IP or an IPv4 CIDR, and port is a number, `a-b` or `*`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AllowRule {
    host: String,
    ports: (u16, u16),
}

impl AllowRule {
    pub fn parse(s: &str) -> Option<AllowRule> {
        let (host, port) = s.rsplit_once(':')?;
        let ports = if port == "*" {
            (1, 65535)
        } else if let Some((a, b)) = port.split_once('-') {
            (a.parse().ok()?, b.parse().ok()?)
        } else {
            let p = port.parse().ok()?;
            (p, p)
        };
        Some(AllowRule {
            host: host.to_ascii_lowercase(),
            ports,
        })
    }

    fn matches(&self, host: &str, ip: Option<IpAddr>, port: u16) -> bool {
        if port < self.ports.0 || port > self.ports.1 {
            return false;
        }
        let h = self.host.as_str();
        if h == "*" {
            return true;
        }
        if let Some(suffix) = h.strip_prefix("*.") {
            let host = host.trim_end_matches('.');
            return host.len() > suffix.len()
                && host.ends_with(suffix)
                && host.as_bytes()[host.len() - suffix.len() - 1] == b'.';
        }
        if let Some((net, len)) = h.split_once('/') {
            if let (Ok(net), Ok(len), Some(IpAddr::V4(ip))) =
                (net.parse::<Ipv4Addr>(), len.parse::<u8>(), ip)
            {
                return in_v4(ip, net, len.min(32));
            }
            return false;
        }
        host.eq_ignore_ascii_case(h)
            || ip.is_some_and(|ip| h.parse::<IpAddr>().is_ok_and(|a| a == ip))
    }
}

/// Operator policy plus the token's restrictions.
#[derive(Clone, Debug)]
pub struct Policy {
    /// Allow private / loopback destinations (development relays on a trusted network only).
    pub allow_private: bool,
    /// Ports always refused.
    pub denied_ports: Vec<u16>,
    /// If non-empty, only matching destinations are allowed.
    pub allow: Vec<AllowRule>,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            allow_private: false,
            denied_ports: alloc::vec![25],
            allow: Vec::new(),
        }
    }
}

impl Policy {
    /// Cheap check before resolution: the port.
    pub fn check_port(&self, port: u16) -> Result<(), Denial> {
        if port == 0 || self.denied_ports.contains(&port) {
            return Err(Denial::BlockedPort);
        }
        Ok(())
    }

    /// Check one resolved address of `host` (the name the client asked for).
    pub fn check_addr(&self, host: &str, ip: IpAddr, port: u16) -> Result<(), Denial> {
        self.check_port(port)?;
        if !self.allow_private && is_non_public(ip) {
            return Err(Denial::PrivateAddress);
        }
        if !self.allow.is_empty() && !self.allow.iter().any(|r| r.matches(host, Some(ip), port)) {
            return Err(Denial::NotAllowed);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::vec;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn non_public_ranges() {
        for a in [
            "127.0.0.1",
            "10.1.2.3",
            "172.31.255.255",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "198.18.0.5",
            "224.0.0.1",
            "255.255.255.255",
            "::1",
            "::",
            "fc00::1",
            "fd12::1",
            "fe80::1",
            "ff02::1",
            "::ffff:127.0.0.1",
            "::ffff:169.254.169.254",
            "::10.0.0.1",
            "64:ff9b::a9fe:a9fe",
        ] {
            assert!(is_non_public(ip(a)), "{a}");
        }
        for a in [
            "1.1.1.1",
            "140.82.112.3",
            "172.32.0.1",
            "2606:4700::1111",
            "::ffff:8.8.8.8",
        ] {
            assert!(!is_non_public(ip(a)), "{a}");
        }
    }

    #[test]
    fn policy_and_allow_lists() {
        let p = Policy::default();
        assert_eq!(
            p.check_addr("metadata", ip("169.254.169.254"), 80),
            Err(Denial::PrivateAddress)
        );
        assert_eq!(p.check_port(25), Err(Denial::BlockedPort));
        assert!(p.check_addr("github.com", ip("140.82.112.3"), 22).is_ok());

        let p = Policy {
            allow: vec![
                AllowRule::parse("*.github.com:22").unwrap(),
                AllowRule::parse("db.example.com:5432").unwrap(),
                AllowRule::parse("8.8.8.0/24:53").unwrap(),
                AllowRule::parse("*:8000-8100").unwrap(),
            ],
            ..Policy::default()
        };
        let gh = ip("140.82.112.3");
        assert!(p.check_addr("ssh.github.com", gh, 22).is_ok());
        assert_eq!(p.check_addr("github.com", gh, 22), Err(Denial::NotAllowed));
        assert!(
            p.check_addr("db.example.com", ip("93.184.216.34"), 5432)
                .is_ok()
        );
        assert!(p.check_addr("dns.google", ip("8.8.8.8"), 53).is_ok());
        assert_eq!(
            p.check_addr("dns.google", ip("8.8.4.4"), 53),
            Err(Denial::NotAllowed)
        );
        assert!(p.check_addr("anything", gh, 8080).is_ok());
        assert_eq!(p.check_addr("anything", gh, 8101), Err(Denial::NotAllowed));
        // Allowed by name but private: still denied.
        assert_eq!(
            p.check_addr("ssh.github.com", ip("10.0.0.1"), 22),
            Err(Denial::PrivateAddress)
        );
        let dev = Policy {
            allow_private: true,
            ..Policy::default()
        };
        assert!(dev.check_addr("localhost", ip("127.0.0.1"), 6379).is_ok());
    }
}
