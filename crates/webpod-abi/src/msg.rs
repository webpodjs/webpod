//! Doorbell and interrupt messages exchanged between an engine and the host over a [`crate::ring`].
//!
//! Every message is [`MSG_SIZE`] bytes:
//!
//! | Offset | Field |
//! |---|---|
//! | 0 | `kind`: u16, see [`Kind`] |
//! | 2 | `device`: u16, device slot assigned at boot |
//! | 4 | `queue`: u16 (`0xffff` when not applicable) |
//! | 6 | reserved, 0 |
//! | 8 | `value`: u32, kind-specific |
//! | 12 | reserved, 0 |

/// Encoded size of a [`Msg`].
pub const MSG_SIZE: usize = 16;
/// `queue` value for messages that are not about a queue.
pub const NO_QUEUE: u16 = 0xffff;

/// Message kinds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u16)]
pub enum Kind {
    /// Engine -> host: the guest kicked `queue` of `device`. `value`: the avail index the guest
    /// wrote, or 0 if unknown.
    QueueNotify = 1,
    /// Host -> engine: raise the used-buffer interrupt for `queue` of `device`. `value`: MSI-X
    /// vector or 0.
    QueueInterrupt = 2,
    /// Host -> engine: the configuration space of `device` changed.
    ConfigInterrupt = 3,
    /// Engine -> host: the guest reset `device` (status written to 0).
    DeviceReset = 4,
    /// Engine -> host: the guest wrote the device status; `value` is the new status byte.
    DeviceStatus = 5,
}

impl Kind {
    fn from_u16(v: u16) -> Option<Self> {
        Some(match v {
            1 => Self::QueueNotify,
            2 => Self::QueueInterrupt,
            3 => Self::ConfigInterrupt,
            4 => Self::DeviceReset,
            5 => Self::DeviceStatus,
            _ => return None,
        })
    }
}

/// A doorbell or interrupt message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Msg {
    /// What happened.
    pub kind: Kind,
    /// Device slot.
    pub device: u16,
    /// Queue index, or [`NO_QUEUE`].
    pub queue: u16,
    /// Kind-specific value.
    pub value: u32,
}

impl Msg {
    /// Encodes the message.
    pub fn encode(&self) -> [u8; MSG_SIZE] {
        let mut b = [0; MSG_SIZE];
        b[0..2].copy_from_slice(&(self.kind as u16).to_le_bytes());
        b[2..4].copy_from_slice(&self.device.to_le_bytes());
        b[4..6].copy_from_slice(&self.queue.to_le_bytes());
        b[8..12].copy_from_slice(&self.value.to_le_bytes());
        b
    }

    /// Decodes a message; `None` for a wrong size or an unknown kind.
    pub fn decode(b: &[u8]) -> Option<Self> {
        if b.len() != MSG_SIZE {
            return None;
        }
        let u16_at = |i: usize| u16::from_le_bytes([b[i], b[i + 1]]);
        Some(Self {
            kind: Kind::from_u16(u16_at(0))?,
            device: u16_at(2),
            queue: u16_at(4),
            value: u32::from_le_bytes([b[8], b[9], b[10], b[11]]),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip() {
        let m = Msg {
            kind: Kind::QueueNotify,
            device: 3,
            queue: 1,
            value: 0x1234_5678,
        };
        let b = m.encode();
        assert_eq!(&b[..6], &[1, 0, 3, 0, 1, 0]);
        assert_eq!(Msg::decode(&b), Some(m));
        assert_eq!(Msg::decode(&b[..15]), None);
        let mut bad = b;
        bad[0] = 99;
        assert_eq!(Msg::decode(&bad), None);
    }
}
