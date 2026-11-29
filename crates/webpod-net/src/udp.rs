//! Guest UDP flows relayed through the egress (raw datagrams, e.g. DNS to a chosen server, NTP,
//! QUIC): the 4-tuple table and the frames synthesized back to the guest.

use core::net::Ipv4Addr;

use smoltcp::phy::ChecksumCapabilities;
use smoltcp::time::{Duration, Instant};
use smoltcp::wire::{
    EthernetAddress, EthernetFrame, EthernetProtocol, EthernetRepr, IpAddress, IpProtocol,
    Ipv4Packet, Ipv4Repr, UdpPacket, UdpRepr,
};

use crate::egress::{StreamId, Target};
use crate::router::Route;

/// (guest address, guest port, destination address, destination port).
pub(crate) type UdpKey = (Ipv4Addr, u16, Ipv4Addr, u16);

/// A flow ends after this long without datagrams either way (relays use the same default).
pub(crate) const UDP_IDLE: Duration = Duration::from_secs(60);

/// Credit offered to the egress per flow: datagrams are written to the guest at once.
pub(crate) const UDP_WINDOW: usize = 256 * 1024;

pub(crate) struct UdpFlow {
    pub id: StreamId,
    pub guest_mac: EthernetAddress,
    pub last: Instant,
}

/// A datagram from the guest admitted for the egress during this poll.
pub(crate) struct UdpOut {
    pub key: UdpKey,
    pub mac: EthernetAddress,
    pub route: Route,
    pub target: Target,
    pub payload: Vec<u8>,
}

/// An Ethernet frame carrying one UDP datagram.
#[allow(clippy::too_many_arguments)]
pub(crate) fn datagram_frame(
    src_mac: EthernetAddress,
    dst_mac: EthernetAddress,
    src: Ipv4Addr,
    src_port: u16,
    dst: Ipv4Addr,
    dst_port: u16,
    payload: &[u8],
) -> Vec<u8> {
    let udp = UdpRepr { src_port, dst_port };
    let ip = Ipv4Repr {
        src_addr: src,
        dst_addr: dst,
        next_header: IpProtocol::Udp,
        payload_len: udp.header_len() + payload.len(),
        hop_limit: 64,
    };
    let eth = EthernetRepr {
        src_addr: src_mac,
        dst_addr: dst_mac,
        ethertype: EthernetProtocol::Ipv4,
    };
    let mut buf = vec![0u8; eth.buffer_len() + ip.buffer_len() + ip.payload_len];
    let caps = ChecksumCapabilities::default();
    let mut frame = EthernetFrame::new_unchecked(&mut buf[..]);
    eth.emit(&mut frame);
    let mut packet = Ipv4Packet::new_unchecked(frame.payload_mut());
    ip.emit(&mut packet, &caps);
    let mut datagram = UdpPacket::new_unchecked(packet.payload_mut());
    udp.emit(
        &mut datagram,
        &IpAddress::Ipv4(src),
        &IpAddress::Ipv4(dst),
        payload.len(),
        |b| b.copy_from_slice(payload),
        &caps,
    );
    buf
}
