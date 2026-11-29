//! Pods on a page LAN (NET-506): other pods' links reached at L3 through the host, and the
//! allow list that limits which of them a guest may open connections to.

use core::net::Ipv4Addr;

use smoltcp::phy::ChecksumCapabilities;
use smoltcp::wire::{
    EthernetAddress, EthernetFrame, EthernetProtocol, EthernetRepr, IpAddress, IpProtocol,
    Ipv4Packet, Ipv4Repr, TcpControl, TcpPacket, TcpRepr, TcpSeqNumber,
};

/// Another pod's link.
pub(crate) struct Peer {
    pub id: u32,
    pub net: u32,
    pub mask: u32,
    pub name: String,
}

/// Peers (by host name, `*` for any) and ports (one, a range, or any) the guest may open
/// connections to. Replies within connections the peers opened always pass.
pub(crate) struct Allow(Vec<AllowEntry>);

/// (host, or None for any; inclusive port range, or None for any).
type AllowEntry = (Option<String>, Option<(u16, u16)>);

impl Allow {
    /// Entries: `pod-b` or `pod-b:*` (any port), `pod-b:8000`, `pod-b:8000-8100`, `*:22`, `*`.
    /// Malformed entries allow nothing.
    pub fn parse(list: &[String]) -> Self {
        Allow(
            list.iter()
                .filter_map(|e| {
                    let (host, port) = match e.rsplit_once(':') {
                        Some((h, p)) => (h, Some(p)),
                        None => (e.as_str(), None),
                    };
                    let host = (host != "*").then(|| host.to_ascii_lowercase());
                    let port = match port {
                        None | Some("*") => None,
                        Some(p) => {
                            let (lo, hi) = p.split_once('-').unwrap_or((p, p));
                            Some((lo.parse().ok()?, hi.parse().ok()?))
                        }
                    };
                    Some((host, port))
                })
                .collect(),
        )
    }

    /// `port` None: a protocol without ports (ICMP), allowed only by entries for any port.
    pub fn permits(&self, host: &str, port: Option<u16>) -> bool {
        self.0.iter().any(|(h, p)| {
            h.as_ref().is_none_or(|h| h.eq_ignore_ascii_case(host))
                && match (p, port) {
                    (None, _) => true,
                    (Some((lo, hi)), Some(port)) => (*lo..=*hi).contains(&port),
                    (Some(_), None) => false,
                }
        })
    }
}

/// A TCP RST answering `syn` (connection refused), as an Ethernet frame for the guest.
pub(crate) fn refuse(
    gateway: EthernetAddress,
    guest: EthernetAddress,
    ip: &Ipv4Packet<&[u8]>,
    syn: &TcpPacket<&[u8]>,
) -> Vec<u8> {
    let tcp = TcpRepr {
        src_port: syn.dst_port(),
        dst_port: syn.src_port(),
        control: TcpControl::Rst,
        seq_number: TcpSeqNumber(0),
        ack_number: Some(syn.seq_number() + 1),
        window_len: 0,
        window_scale: None,
        max_seg_size: None,
        sack_permitted: false,
        sack_ranges: [None; 3],
        timestamp: None,
        payload: &[],
    };
    let (src, dst): (Ipv4Addr, Ipv4Addr) = (ip.dst_addr(), ip.src_addr());
    let ipr = Ipv4Repr {
        src_addr: src,
        dst_addr: dst,
        next_header: IpProtocol::Tcp,
        payload_len: tcp.buffer_len(),
        hop_limit: 64,
    };
    let eth = EthernetRepr {
        src_addr: gateway,
        dst_addr: guest,
        ethertype: EthernetProtocol::Ipv4,
    };
    let mut buf = vec![0u8; eth.buffer_len() + ipr.buffer_len() + ipr.payload_len];
    let caps = ChecksumCapabilities::default();
    let mut frame = EthernetFrame::new_unchecked(&mut buf[..]);
    eth.emit(&mut frame);
    let mut packet = Ipv4Packet::new_unchecked(frame.payload_mut());
    ipr.emit(&mut packet, &caps);
    let mut segment = TcpPacket::new_unchecked(packet.payload_mut());
    tcp.emit(
        &mut segment,
        &IpAddress::Ipv4(src),
        &IpAddress::Ipv4(dst),
        &caps,
    );
    buf
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allow_entries() {
        let a = Allow::parse(&[
            "pod-b:8000".into(),
            "db:5432-5433".into(),
            "*:22".into(),
            "Cache".into(),
            "bad:port".into(),
        ]);
        assert!(a.permits("pod-b", Some(8000)));
        assert!(!a.permits("pod-b", Some(8001)));
        assert!(!a.permits("pod-b", None));
        assert!(a.permits("db", Some(5433)));
        assert!(a.permits("anything", Some(22)));
        assert!(a.permits("cache", Some(1)) && a.permits("cache", None));
        assert!(!a.permits("bad", Some(1)));
        assert!(!Allow::parse(&[]).permits("pod-b", Some(80)));
        assert!(Allow::parse(&["*".into()]).permits("x", None));
    }
}
