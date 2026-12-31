//! Streaming .lblob v1 framing. Only publish decoded bytes after digest verification.
use crate::LocusError;
use chacha20poly1305::{aead::AeadInPlace, ChaCha20Poly1305};
use rand::{rngs::OsRng, RngCore};
use std::io::{self, Read, Write};

pub const CHUNK_SIZE: usize = 65536;
const ENCRYPTED: u8 = 1;
const COMPRESSED: u8 = 2;
const TAG: usize = 16;

pub fn derive_blob_subkey(master_key: &[u8; 32]) -> [u8; 32] {
    blake3::derive_key("locus-v1-blob-key", master_key)
}

pub(super) fn random<const N: usize>() -> Result<[u8; N], LocusError> {
    let mut bytes = [0; N];
    OsRng
        .try_fill_bytes(&mut bytes)
        .map_err(|e| LocusError::IoError(e.to_string()))?;
    Ok(bytes)
}

fn binding(mut nonce: [u8; 12], id: &blake3::Hash, index: u64, last: bool) -> ([u8; 12], [u8; 41]) {
    let mut aad = [0; 41];
    aad[..32].copy_from_slice(id.as_bytes());
    aad[32..40].copy_from_slice(&index.to_le_bytes());
    aad[40] = u8::from(last);
    for (byte, mask) in nonce.iter_mut().zip(index.to_le_bytes()) {
        *byte ^= mask;
    }
    (nonce, aad)
}

pub(super) fn encode(
    mut out: impl Write,
    data: &[u8],
    id: &blake3::Hash,
    cipher: Option<&ChaCha20Poly1305>,
    compress: bool,
) -> Result<(), LocusError> {
    let nonce = if cipher.is_some() { random()? } else { [0; 12] };
    let flags = if cipher.is_some() { ENCRYPTED } else { 0 };
    // One flag covers every chunk. Probe once and reuse the first frame.
    #[cfg(feature = "zstd")]
    let mut first = if compress && !data.is_empty() {
        let sample = &data[..data.len().min(CHUNK_SIZE)];
        let frame = zstd::bulk::compress(sample, 3)?;
        (frame.len() < sample.len()).then_some(frame)
    } else {
        None
    };
    #[cfg(feature = "zstd")]
    let flags = if first.is_some() {
        flags | COMPRESSED
    } else {
        flags
    };
    #[cfg(not(feature = "zstd"))]
    let _ = compress;

    out.write_all(b"LCLB")?;
    out.write_all(&[1, flags])?;
    out.write_all(&(CHUNK_SIZE as u32).to_le_bytes())?;
    out.write_all(&(data.len() as u64).to_le_bytes())?;
    out.write_all(&nonce)?;
    let chunks = data.chunks(CHUNK_SIZE);
    let count = chunks.len();
    for (i, chunk) in chunks.enumerate() {
        #[cfg(feature = "zstd")]
        let mut payload = if flags & COMPRESSED != 0 {
            match first.take() {
                Some(frame) => frame,
                None => zstd::bulk::compress(chunk, 3)?,
            }
        } else {
            chunk.to_vec()
        };
        #[cfg(not(feature = "zstd"))]
        let mut payload = chunk.to_vec();
        if let Some(cipher) = cipher {
            let (n, aad) = binding(nonce, id, i as u64, i + 1 == count);
            cipher
                .encrypt_in_place((&n).into(), &aad, &mut payload)
                .map_err(|_| LocusError::IoError("blob encryption failed".into()))?;
        }
        out.write_all(&(payload.len() as u32).to_le_bytes())?;
        out.write_all(&payload)?;
    }
    Ok(())
}

fn corrupt(reason: &str) -> LocusError {
    LocusError::BlobCorrupted(reason.into())
}

fn read_exact(input: &mut impl Read, buf: &mut [u8]) -> Result<(), LocusError> {
    input.read_exact(buf).map_err(|e| {
        if e.kind() == io::ErrorKind::UnexpectedEof {
            corrupt("truncated blob")
        } else {
            e.into()
        }
    })
}

fn field<const N: usize>(input: &mut impl Read) -> Result<[u8; N], LocusError> {
    let mut bytes = [0; N];
    read_exact(input, &mut bytes)?;
    Ok(bytes)
}

pub(super) fn decode(
    mut input: impl Read,
    id: &blake3::Hash,
    cipher: Option<&ChaCha20Poly1305>,
) -> Result<Vec<u8>, LocusError> {
    let prefix = field::<6>(&mut input)?;
    let flags = prefix[5];
    let compressed = flags & COMPRESSED != 0;
    let chunk_size = u32::from_le_bytes(field(&mut input)?) as usize;
    let mut remaining = u64::from_le_bytes(field(&mut input)?);
    let nonce = field::<12>(&mut input)?;
    if &prefix[..5] != b"LCLB\x01"
        || flags & !(ENCRYPTED | COMPRESSED) != 0
        || (flags & ENCRYPTED != 0) != cipher.is_some()
        || chunk_size != CHUNK_SIZE
        || (cipher.is_none() && nonce != [0; 12])
        || (compressed && remaining == 0)
    {
        return Err(corrupt("invalid v1 header"));
    }
    #[cfg(not(feature = "zstd"))]
    if compressed {
        return Err(LocusError::IoError(
            "reading compressed blobs requires zstd".into(),
        ));
    }
    let mut data = Vec::new();
    let mut hash = blake3::Hasher::new();
    let mut index = 0;
    while remaining > 0 {
        let expected = remaining.min(CHUNK_SIZE as u64) as usize;
        let len = u32::from_le_bytes(field(&mut input)?) as usize;
        // Bound allocations before trusting any size from disk.
        let tag = if cipher.is_some() { TAG } else { 0 };
        if len <= tag || len > CHUNK_SIZE * 2 + tag || (!compressed && len != expected + tag) {
            return Err(corrupt("invalid chunk length"));
        }
        let mut payload = vec![0; len];
        read_exact(&mut input, &mut payload)?;
        remaining -= expected as u64;
        if let Some(cipher) = cipher {
            let (n, aad) = binding(nonce, id, index, remaining == 0);
            cipher
                .decrypt_in_place((&n).into(), &aad, &mut payload)
                .map_err(|_| corrupt("chunk authentication failed"))?;
        }
        #[cfg(feature = "zstd")]
        if compressed {
            if zstd::zstd_safe::find_frame_compressed_size(&payload) != Ok(payload.len()) {
                return Err(corrupt("invalid zstd frame"));
            }
            payload = zstd::bulk::decompress(&payload, expected)
                .map_err(|_| corrupt("invalid compressed chunk"))?;
        }
        if payload.len() != expected {
            return Err(corrupt("incorrect decoded length"));
        }
        hash.update(&payload);
        data.extend_from_slice(&payload);
        index += 1;
    }
    if input.read(&mut [0])? != 0 || hash.finalize() != *id {
        return Err(corrupt("trailing bytes or digest mismatch"));
    }
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chacha20poly1305::KeyInit;

    #[test]
    fn v1_binding_layout() {
        let id = blake3::hash(b"fixture");
        let (nonce, aad) = binding([0xff; 12], &id, 0x0102, true);
        assert_eq!(
            nonce,
            [0xfd, 0xfe, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255]
        );
        assert_eq!(&aad[..32], id.as_bytes());
        assert_eq!(&aad[32..], &[2, 1, 0, 0, 0, 0, 0, 0, 1]);
    }

    #[test]
    fn encrypted_boundaries_and_framing() -> Result<(), LocusError> {
        let cipher = ChaCha20Poly1305::new(&derive_blob_subkey(&[1; 32]).into());
        for size in [0, 7, CHUNK_SIZE, CHUNK_SIZE * 4 + 1] {
            let plain = vec![42; size];
            let id = blake3::hash(&plain);
            let mut raw = Vec::new();
            encode(&mut raw, &plain, &id, Some(&cipher), false)?;
            assert_eq!(&raw[..6], b"LCLB\x01\x01");
            assert_eq!(&raw[6..10], &65536u32.to_le_bytes());
            assert_eq!(&raw[10..18], &(size as u64).to_le_bytes());
            assert_eq!(raw.len(), 30 + size + size.div_ceil(CHUNK_SIZE) * 20);
            assert_eq!(decode(&raw[..], &id, Some(&cipher))?, plain);
        }
        Ok(())
    }

    #[test]
    fn rejects_tampering_and_reordering() -> Result<(), LocusError> {
        let cipher = ChaCha20Poly1305::new(&[1; 32].into());
        let plain = vec![7; CHUNK_SIZE * 2];
        let id = blake3::hash(&plain);
        let mut raw = Vec::new();
        encode(&mut raw, &plain, &id, Some(&cipher), false)?;
        let reject = |bytes: &[u8]| {
            assert!(matches!(
                decode(bytes, &id, Some(&cipher)),
                Err(LocusError::BlobCorrupted(_))
            ))
        };
        for offset in [0, 4, 5, 6, 10, 18, 30, 34, raw.len() - 1] {
            raw[offset] ^= 0x80;
            reject(&raw);
            raw[offset] ^= 0x80;
        }
        reject(&raw[..29]);
        reject(&raw[..raw.len() - 1]);
        raw.push(0);
        reject(&raw);
        raw.pop();
        raw[30..].rotate_left(CHUNK_SIZE + 20);
        reject(&raw);
        Ok(())
    }

    #[test]
    fn plaintext_framing_and_digest() -> Result<(), LocusError> {
        let data = b"clear";
        let id = blake3::hash(data);
        let mut raw = Vec::new();
        encode(&mut raw, data, &id, None, false)?;
        assert_eq!(raw[5], 0);
        assert_eq!(&raw[18..30], &[0; 12]);
        assert_eq!(&raw[30..34], &5u32.to_le_bytes());
        assert_eq!(&raw[34..], data);
        assert_eq!(decode(&raw[..], &id, None)?, data);
        raw[34] ^= 1;
        assert!(matches!(
            decode(&raw[..], &id, None),
            Err(LocusError::BlobCorrupted(_))
        ));
        Ok(())
    }

    #[cfg(feature = "zstd")]
    #[test]
    fn compression_probe_controls_all_frames() -> Result<(), LocusError> {
        use rand::{rngs::StdRng, SeedableRng};
        let mut noise = vec![0; CHUNK_SIZE];
        StdRng::seed_from_u64(19).fill_bytes(&mut noise);
        let mut mixed = vec![b'a'; CHUNK_SIZE * 3];
        mixed.extend_from_slice(&noise);
        let cipher = ChaCha20Poly1305::new(&[8; 32].into());
        for (data, compressed) in [(noise, false), (mixed, true)] {
            let mut raw = Vec::new();
            let id = blake3::hash(&data);
            encode(&mut raw, &data, &id, Some(&cipher), true)?;
            assert_eq!(raw[5] & COMPRESSED != 0, compressed);
            assert_eq!(raw.len() < data.len(), compressed);
            assert_eq!(decode(&raw[..], &id, Some(&cipher))?, data);
        }
        Ok(())
    }
}
