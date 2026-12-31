use crate::{LocusError, Quantization};

// Stream components so encoders don't allocate an intermediate normalized vector.
fn normalized(vector: &[f32]) -> Result<impl Iterator<Item = f32> + '_, LocusError> {
    // Widen before squaring to handle both subnormal and very large finite f32s.
    let norm = vector
        .iter()
        .map(|&x| f64::from(x).powi(2))
        .sum::<f64>()
        .sqrt();
    if norm == 0.0 || !norm.is_finite() {
        return Err(LocusError::SqlError(
            "vector must be nonempty and have a finite, nonzero L2 norm".into(),
        ));
    }
    Ok(vector.iter().map(move |&x| (f64::from(x) / norm) as f32))
}

/// Return a unit vector in the input direction.
pub fn l2_normalize(vector: &[f32]) -> Result<Vec<f32>, LocusError> {
    Ok(normalized(vector)?.collect())
}

/// Encode normalized components as signed bytes in the range -127 through 127.
pub fn encode_int8(vector: &[f32]) -> Result<Vec<u8>, LocusError> {
    Ok(normalized(vector)?
        .map(|x| (x.clamp(-1.0, 1.0) * 127.0).round() as i8 as u8)
        .collect())
}

/// Encode normalized components as little-endian IEEE-754 floats.
pub fn encode_float32(vector: &[f32]) -> Result<Vec<u8>, LocusError> {
    Ok(normalized(vector)?.flat_map(f32::to_le_bytes).collect())
}

/// Pack nonnegative components as set bits, least significant bit first.
pub fn encode_binary(vector: &[f32]) -> Result<Vec<u8>, LocusError> {
    if vector.len() % 8 != 0 {
        return Err(LocusError::SqlError(format!(
            "binary vector dimension must be a multiple of 8, got {}",
            vector.len()
        )));
    }
    let values = normalized(vector)?;
    let mut bytes = vec![0; vector.len() / 8];
    for (i, x) in values.enumerate() {
        if x >= 0.0 {
            bytes[i / 8] |= 1 << (i % 8);
        }
    }
    Ok(bytes)
}

/// Normalize and encode a vector using the selected storage format.
pub fn encode_vector(vector: &[f32], quantization: Quantization) -> Result<Vec<u8>, LocusError> {
    match quantization {
        Quantization::Int8 => encode_int8(vector),
        Quantization::Float32 => encode_float32(vector),
        Quantization::Binary => encode_binary(vector),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encoded_sizes_for_384_dimensions() {
        for (mode, size) in [
            (Quantization::Int8, 384),
            (Quantization::Float32, 1536),
            (Quantization::Binary, 48),
        ] {
            assert_eq!(encode_vector(&[1.0; 384], mode).unwrap().len(), size);
        }
    }

    #[test]
    fn normalization_preserves_direction_and_handles_extreme_scales() {
        let v = l2_normalize(&[3.0, -4.0]).unwrap();
        assert_eq!(v, [0.6, -0.8]);
        assert!((v[0].hypot(v[1]) - 1.0).abs() < 1e-5);
        for x in [f32::MAX, f32::from_bits(1)] {
            assert_eq!(l2_normalize(&[x]).unwrap(), [1.0]);
        }
    }

    #[test]
    fn rejects_invalid_vectors() {
        for v in [
            &[][..],
            &[0.0; 4],
            &[1.0, f32::NAN],
            &[f32::INFINITY],
            &[f32::NEG_INFINITY],
        ] {
            assert!(matches!(l2_normalize(v), Err(LocusError::SqlError(_))));
        }
        assert!(matches!(
            encode_binary(&[1.0; 9]),
            Err(LocusError::SqlError(_))
        ));
    }

    #[test]
    fn binary_packs_lsb_first_and_sets_zero_bits() {
        let v = [
            1., -1., 0., -1., -1., -1., -1., 1., -1., 1., -1., -1., -1., -1., -1., -1.,
        ];
        assert_eq!(encode_binary(&v).unwrap(), [0x85, 0x02]);
    }

    #[test]
    fn int8_rounds_signed_halves_away_from_zero() {
        assert_eq!(
            encode_int8(&[1., -1., 1., -1.]).unwrap(),
            [64, 192, 64, 192]
        );
        assert_eq!(encode_int8(&[-2., 0.]).unwrap(), [129, 0]);
        assert_eq!(encode_int8(&[2.]).unwrap(), [127]);
    }

    #[test]
    fn float32_round_trips_normalized_values() {
        let bytes = encode_float32(&[3., -4.]).unwrap();
        let decoded: Vec<_> = bytes
            .chunks_exact(4)
            .map(|chunk| f32::from_le_bytes(chunk.try_into().unwrap()))
            .collect();
        assert_eq!(decoded, [0.6, -0.8]);
    }
}
