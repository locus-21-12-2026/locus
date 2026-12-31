//! Hybrid logical timestamps and local identifiers.
use crate::{encode_hex, LocusError};
use rand::{rngs::OsRng, RngCore};
use std::{
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

const TICKS_PER_MS: u64 = 10_000;
const MAX_MS: u64 = 9_999_999_999_999;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HlcTimestamp {
    pub ms: u64,
    pub counter: u16,
    pub device_id: String,
}

fn validate_device(id: &str) -> Result<(), LocusError> {
    if id.is_empty() || id.contains('-') {
        return Err(LocusError::IoError(
            "HLC device ID must be nonempty and contain no hyphens".into(),
        ));
    }
    Ok(())
}

pub fn parse_hlc(hlc: &str) -> Result<HlcTimestamp, LocusError> {
    let invalid = || LocusError::IoError("invalid HLC timestamp".into());
    let mut parts = hlc.splitn(3, '-');
    let ms = parts.next().ok_or_else(invalid)?;
    let counter = parts.next().ok_or_else(invalid)?;
    let device_id = parts.next().ok_or_else(invalid)?;
    validate_device(device_id)?;
    if ms.len() != 13
        || counter.len() != 4
        || !ms
            .bytes()
            .chain(counter.bytes())
            .all(|b| b.is_ascii_digit())
    {
        return Err(invalid());
    }
    Ok(HlcTimestamp {
        ms: ms.parse().map_err(|_| invalid())?,
        counter: counter.parse().map_err(|_| invalid())?,
        device_id: device_id.into(),
    })
}

pub struct HlcClock {
    device_id: String,
    // Pack the decimal counter into the low four digits so increments carry into ms.
    last: Mutex<Option<u64>>,
}

impl HlcClock {
    pub fn new(device_id: impl Into<String>) -> Result<Self, LocusError> {
        let device_id = device_id.into();
        validate_device(&device_id)?;
        Ok(Self {
            device_id,
            last: Mutex::new(None),
        })
    }

    pub fn tick(&self) -> String {
        self.tick_at(now_ms())
    }

    /// Returns an empty string without changing state if the timestamp exceeds 13 digits.
    pub fn tick_at(&self, physical_ms: u64) -> String {
        self.advance(physical_ms, None).unwrap_or_default()
    }

    pub fn observe(&self, remote_hlc: &str) -> Result<String, LocusError> {
        self.observe_at(remote_hlc, now_ms())
    }

    pub fn observe_at(&self, remote_hlc: &str, physical_ms: u64) -> Result<String, LocusError> {
        let remote = parse_hlc(remote_hlc)?;
        self.advance(
            physical_ms,
            Some(remote.ms * TICKS_PER_MS + u64::from(remote.counter)),
        )
    }

    fn advance(&self, physical_ms: u64, remote: Option<u64>) -> Result<String, LocusError> {
        let mut last = self.last.lock().unwrap_or_else(|e| e.into_inner());
        let floor = (*last).max(remote).map_or(0, |n| n + 1);
        let next = physical_ms.saturating_mul(TICKS_PER_MS).max(floor);
        let ms = next / TICKS_PER_MS;
        if ms > MAX_MS {
            return Err(LocusError::IoError("HLC timestamp out of range".into()));
        }
        *last = Some(next);
        drop(last);
        Ok(format!(
            "{ms:013}-{:04}-{}",
            next % TICKS_PER_MS,
            self.device_id
        ))
    }
}

fn random_bytes<const N: usize>(
    fill: impl FnOnce(&mut [u8]) -> Result<(), rand::Error>,
) -> Result<[u8; N], LocusError> {
    let mut bytes = [0; N];
    fill(&mut bytes).map_err(|err| LocusError::IoError(format!("OS randomness failed: {err}")))?;
    Ok(bytes)
}

pub fn generate_device_id() -> Result<String, LocusError> {
    let bytes = random_bytes::<6>(|buf| OsRng.try_fill_bytes(buf))?;
    Ok(encode_hex(&bytes))
}

/// RFC 9562 UUIDv7. IDs within the same millisecond have random order.
pub fn generate_id() -> Result<String, LocusError> {
    uuid_at(now_ms())
}

fn uuid_at(ms: u64) -> Result<String, LocusError> {
    let mut bytes = [0; 16];
    bytes[..6].copy_from_slice(&ms.to_be_bytes()[2..]);
    bytes[6..].copy_from_slice(&random_bytes::<10>(|buf| OsRng.try_fill_bytes(buf))?);
    bytes[6] = (bytes[6] & 0x0f) | 0x70;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = encode_hex(&bytes);
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rollback_and_rollover() {
        let clock = HlcClock::new("local").unwrap();
        assert_eq!(clock.tick_at(42), "0000000000042-0000-local");
        for i in 1..10000 {
            assert_eq!(clock.tick_at(1), format!("0000000000042-{i:04}-local"));
        }
        assert_eq!(clock.tick_at(42), "0000000000043-0000-local");
        assert_eq!(clock.tick_at(50), "0000000000050-0000-local");
    }

    #[test]
    fn rapid_ticks() {
        let clock = HlcClock::new("local").unwrap();
        let mut previous = clock.tick();
        for _ in 1..10000 {
            let next = clock.tick();
            assert!(next > previous);
            previous = next;
        }
    }

    #[test]
    fn merge() {
        let c = HlcClock::new("a").unwrap();
        assert_eq!(
            c.observe_at("0000000000010-0005-b", 1).unwrap(),
            "0000000000010-0006-a"
        );
        assert_eq!(
            c.observe_at("0000000000010-0009-b", 10).unwrap(),
            "0000000000010-0010-a"
        );
        assert_eq!(
            c.observe_at("0000000000010-0001-b", 9).unwrap(),
            "0000000000010-0011-a"
        );
        assert_eq!(
            c.observe_at("0000000000010-9999-b", 10).unwrap(),
            "0000000000011-0000-a"
        );
        assert_eq!(
            c.observe_at("0000000000010-0000-b", 12).unwrap(),
            "0000000000012-0000-a"
        );
        let remote = "9000000000000-0020-z";
        assert!(c.observe(remote).unwrap().as_str() > remote);
    }

    #[test]
    fn invalid_input_preserves_state() {
        for id in ["", "a-b"] {
            assert!(HlcClock::new(id).is_err());
        }
        let c = HlcClock::new("a").unwrap();
        for bad in [
            "",
            "1-0000-a",
            "0000000000001-001-a",
            "0000000000001-+001-a",
            "0000000000001-0000-",
            "0000000000001-0000-a-b",
            "9999999999999-9999-b",
        ] {
            assert!(c.observe(bad).is_err());
        }
        assert!(c.tick_at(u64::MAX).is_empty());
        assert_eq!(c.tick_at(0), "0000000000000-0000-a");
    }

    #[test]
    fn concurrent_ticks() {
        use std::{collections::HashSet, thread};
        let c = HlcClock::new("a").unwrap();
        thread::scope(|s| {
            let workers: Vec<_> = (0..4)
                .map(|_| s.spawn(|| (0..1000).map(|_| c.tick()).collect::<Vec<_>>()))
                .collect();
            let unique: HashSet<_> = workers
                .into_iter()
                .flat_map(|w| w.join().unwrap())
                .collect();
            assert_eq!(unique.len(), 4000);
        });
    }

    #[test]
    fn randomness_failure_returns_io_error() {
        let result = random_bytes::<6>(|_| {
            Err(rand::Error::new(std::io::Error::from(
                std::io::ErrorKind::Other,
            )))
        });
        assert!(matches!(result, Err(LocusError::IoError(_))));
    }

    #[test]
    fn identifiers() {
        let device = generate_device_id().unwrap();
        assert_eq!(device.len(), 12);
        assert!(device
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
        let id = generate_id().unwrap();
        assert_eq!(
            id.split('-').map(str::len).collect::<Vec<_>>(),
            [8, 4, 4, 4, 12]
        );
        assert!(id.replace('-', "").bytes().all(|b| b.is_ascii_hexdigit()));
        assert_eq!(&id[14..15], "7");
        assert!(matches!(id.as_bytes()[19], b'8' | b'9' | b'a' | b'b'));
        assert!(uuid_at(0x0123456789ab)
            .unwrap()
            .starts_with("01234567-89ab-"));
        assert!(uuid_at(65535).unwrap() < uuid_at(65536).unwrap());
    }
}
