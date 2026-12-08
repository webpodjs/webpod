//! Static configuration of the virtual network the guest sees.

use core::net::Ipv4Addr;

/// Layout of the virtual LAN between the guest and the webpod gateway.
///
/// The gateway (this stack) answers ARP, DHCP, DNS and ICMP echo, and terminates every TCP
/// connection the guest opens, whatever its destination address (transparent proxy).
#[derive(Clone, Debug)]
pub struct NetConfig {
    /// MAC address of the gateway.
    pub gateway_mac: [u8; 6],
    /// Address of the gateway; also the default route and DNS server handed out by DHCP.
    pub gateway_ip: Ipv4Addr,
    /// Prefix length of the guest LAN.
    pub prefix_len: u8,
    /// Address leased to the guest by DHCP.
    pub guest_ip: Ipv4Addr,
    /// Network of fake IPs handed out by the DNS server (RFC 2544 benchmark range by default).
    pub fake_ip_net: Ipv4Addr,
    /// Prefix length of [`Self::fake_ip_net`].
    pub fake_ip_prefix_len: u8,
    /// MTU of the virtual link.
    pub mtu: usize,
    /// DHCP lease time in seconds.
    pub lease_secs: u32,
    /// TTL of synthesized DNS answers, in seconds.
    pub dns_ttl: u32,
    /// Static host entries resolved by the DNS server (name, address).
    pub hosts: Vec<(String, Ipv4Addr)>,
    /// How long a new TCP connection may stay silent before it is treated as a raw stream, in
    /// milliseconds, when a relay could carry it as raw TCP (server-speaks-first protocols on
    /// ports not known to be server-first; those go to their route at once).
    pub sniff_timeout_ms: u64,
    /// How long to wait for the first bytes when the client is known to speak first (TLS ports)
    /// or raw TCP to the target is denied: emulated clients can be slow to send them, and giving
    /// up would only reset the connection. Silent connections are reset after this.
    pub sniff_wait_ms: u64,
    /// Seed for the TCP stack (initial sequence numbers, ephemeral ports).
    pub random_seed: u64,
    /// Receive buffer per gateway TCP connection (bounds the guest's upload window).
    pub tcp_rx_buffer: usize,
    /// Send buffer per gateway TCP connection (bounds bytes in flight towards the guest).
    pub tcp_tx_buffer: usize,
    /// Whether a guest is on the link. Without one (a host-only pod) an inbound connection to a
    /// port no host process listens on is refused at once instead of sent to the guest's address.
    pub guest: bool,
}

impl Default for NetConfig {
    fn default() -> Self {
        Self {
            gateway_mac: [0x02, 0x57, 0x50, 0x00, 0x00, 0x01],
            gateway_ip: Ipv4Addr::new(192, 168, 127, 1),
            prefix_len: 24,
            guest_ip: Ipv4Addr::new(192, 168, 127, 2),
            fake_ip_net: Ipv4Addr::new(198, 18, 0, 0),
            fake_ip_prefix_len: 16,
            mtu: 1500,
            lease_secs: 86400,
            dns_ttl: 300,
            hosts: vec![(
                "host.webpod.internal".into(),
                Ipv4Addr::new(192, 168, 127, 1),
            )],
            sniff_timeout_ms: 2000,
            sniff_wait_ms: 60_000,
            random_seed: 0x5765_6250_6f64,
            tcp_rx_buffer: 256 * 1024,
            tcp_tx_buffer: 256 * 1024,
            guest: true,
        }
    }
}

impl NetConfig {
    pub(crate) fn subnet_mask(&self) -> Ipv4Addr {
        prefix_mask(self.prefix_len)
    }
}

pub(crate) fn prefix_mask(len: u8) -> Ipv4Addr {
    let bits = if len == 0 {
        0
    } else {
        u32::MAX << (32 - u32::from(len.min(32)))
    };
    Ipv4Addr::from(bits)
}
