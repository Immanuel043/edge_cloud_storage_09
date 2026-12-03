//! Convergent encryption for content-addressed deduplication.
//!
//! Matches the Python implementation in `deduplication_enhanced.py`:
//!   1. PBKDF2-HMAC-SHA256 key derivation from content hash + user salt
//!   2. HMAC-SHA256 synthetic IV derivation (deterministic per block)
//!   3. AES-256-GCM encryption
//!
//! Output format: nonce(12) || tag(16) || ciphertext
//!   (matches Python: nonce + encryptor.tag + encrypted_data)

use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use ring::digest::{digest, SHA256};
use ring::hmac;
use ring::pbkdf2;
use parking_lot::Mutex;
use std::num::{NonZeroU32, NonZeroUsize};
use tracing::{debug, instrument};

use crate::error::CryptoError;

const PBKDF2_ITERATIONS: u32 = 100_000;
const KEY_LEN: usize = 32;
const NONCE_LEN: usize = 12;
const TAG_LEN: usize = 16;

/// Derive a user-specific salt from user_id.
/// Mirrors Python: `hashlib.sha256(f"dedup_user_{user_id}_salt".encode()).digest()`
fn derive_user_salt(user_id: &str) -> [u8; 32] {
    let input = format!("dedup_user_{}_salt", user_id);
    let d = digest(&SHA256, input.as_bytes());
    let mut salt = [0u8; 32];
    salt.copy_from_slice(d.as_ref());
    salt
}

// LRU cache for PBKDF2-derived keys: avoids re-running 100k iterations for
// the same (content_hash, salt) pair (the whole point of convergent/dedup).
lazy_static::lazy_static! {
    static ref PBKDF2_KEY_CACHE: Mutex<lru::LruCache<[u8; 64], [u8; KEY_LEN]>> =
        Mutex::new(lru::LruCache::new(NonZeroUsize::new(1024).unwrap()));
}

/// Derive convergent encryption key from content hash bytes + user salt.
/// Mirrors Python: `hashlib.pbkdf2_hmac('sha256', content_hash, salt, 100000, dklen=32)`
///
/// `content_hash_bytes` is the raw 32-byte SHA-256 digest of the block data.
/// Results are cached in an LRU cache keyed on `(content_hash, salt)`.
fn derive_key(content_hash_bytes: &[u8; 32], salt: &[u8; 32]) -> [u8; KEY_LEN] {
    let mut cache_key = [0u8; 64];
    cache_key[..32].copy_from_slice(content_hash_bytes);
    cache_key[32..].copy_from_slice(salt);

    let mut cache = PBKDF2_KEY_CACHE.lock();
    if let Some(cached) = cache.get(&cache_key) {
        return *cached;
    }

    let mut key = [0u8; KEY_LEN];
    pbkdf2::derive(
        pbkdf2::PBKDF2_HMAC_SHA256,
        NonZeroU32::new(PBKDF2_ITERATIONS).unwrap(),
        salt,
        content_hash_bytes,
        &mut key,
    );
    cache.put(cache_key, key);
    key
}

/// Derive a deterministic 12-byte IV from key + block_hash_hex.
/// Mirrors Python:
/// ```python
/// hmac.new(block_key, new_block['hash'].encode(), hashlib.sha256).digest()[:12]
/// ```
fn derive_synthetic_iv(key: &[u8; KEY_LEN], block_hash_hex: &str) -> [u8; NONCE_LEN] {
    let signing_key = hmac::Key::new(hmac::HMAC_SHA256, key);
    let tag = hmac::sign(&signing_key, block_hash_hex.as_bytes());
    let mut iv = [0u8; NONCE_LEN];
    iv.copy_from_slice(&tag.as_ref()[..NONCE_LEN]);
    iv
}

/// Perform convergent encryption for a dedup block.
///
/// Returns the encrypted blob: `nonce(12) || tag(16) || ciphertext`.
///
/// The caller supplies the block data and its hex-encoded SHA-256 hash
/// plus the user_id for salt derivation.
///
/// **Important**: `block_hash_hex` MUST be the hex SHA-256 of the *original*
/// plaintext (before any compression).  The key is derived from this hash so
/// that `convergent_decrypt` — which also uses `block_hash_hex` — produces
/// the same key regardless of whether the input was compressed.
#[instrument(skip(block_data), fields(block_hash = %block_hash_hex, data_len = block_data.len()))]
pub fn convergent_encrypt(
    block_data: &[u8],
    block_hash_hex: &str,
    user_id: &str,
) -> Result<Vec<u8>, CryptoError> {
    // 1. Content hash as raw bytes — derived from block_hash_hex (original
    //    plaintext hash), NOT from block_data which may be compressed.
    let content_hash_bytes: [u8; 32] = hex_to_bytes32(block_hash_hex)
        .ok_or_else(|| CryptoError::RingError("Invalid block_hash_hex".into()))?;

    // 2. Derive user salt
    let salt = derive_user_salt(user_id);

    // 3. Derive key via PBKDF2
    let key = derive_key(&content_hash_bytes, &salt);

    // 4. Derive deterministic IV via HMAC
    let iv = derive_synthetic_iv(&key, block_hash_hex);

    debug!("Convergent encrypt: PBKDF2 + AES-256-GCM");

    // 5. AES-256-GCM encrypt
    let unbound_key = UnboundKey::new(&AES_256_GCM, &key)?;
    let sealing_key = LessSafeKey::new(unbound_key);
    let nonce = Nonce::assume_unique_for_key(iv);

    let mut in_out = Vec::with_capacity(block_data.len() + AES_256_GCM.tag_len());
    in_out.extend_from_slice(block_data);

    // Encrypt in place, appending tag
    sealing_key
        .seal_in_place_append_tag(nonce, Aad::empty(), &mut in_out)
        .map_err(|_| CryptoError::EncryptionFailed)?;

    // in_out = ciphertext || tag(16)
    // We need: nonce(12) || tag(16) || ciphertext  (to match Python format)
    let ct_len = in_out.len() - TAG_LEN;
    let tag_bytes: [u8; TAG_LEN] = in_out[ct_len..].try_into().unwrap();
    let ciphertext = &in_out[..ct_len];

    let mut output = Vec::with_capacity(NONCE_LEN + TAG_LEN + ct_len);
    output.extend_from_slice(&iv);
    output.extend_from_slice(&tag_bytes);
    output.extend_from_slice(ciphertext);

    Ok(output)
}

/// Perform convergent decryption for a dedup block.
///
/// Input format: `nonce(12) || tag(16) || ciphertext` (as produced by `convergent_encrypt`).
///
/// `block_hash_hex` is the hex SHA-256 of the original plaintext, used for
/// key + IV derivation (same as during encryption).
#[instrument(skip(encrypted_data), fields(block_hash = %block_hash_hex, data_len = encrypted_data.len()))]
pub fn convergent_decrypt(
    encrypted_data: &[u8],
    block_hash_hex: &str,
    user_id: &str,
) -> Result<Vec<u8>, CryptoError> {
    // 1. Parse nonce(12), tag(16), ciphertext from input
    if encrypted_data.len() < NONCE_LEN + TAG_LEN {
        return Err(CryptoError::InvalidCiphertext);
    }

    let nonce_bytes: [u8; NONCE_LEN] = encrypted_data[..NONCE_LEN]
        .try_into()
        .map_err(|_| CryptoError::InvalidCiphertext)?;
    let tag_bytes = &encrypted_data[NONCE_LEN..NONCE_LEN + TAG_LEN];
    let ciphertext = &encrypted_data[NONCE_LEN + TAG_LEN..];

    // 2. Convert block_hash_hex to raw bytes for key derivation
    let content_hash_bytes: [u8; 32] = hex_to_bytes32(block_hash_hex)
        .ok_or_else(|| CryptoError::RingError("Invalid block_hash_hex".into()))?;

    // 3. Derive user salt
    let salt = derive_user_salt(user_id);

    // 4. Derive key via PBKDF2 (same as encryption)
    let key = derive_key(&content_hash_bytes, &salt);

    debug!("Convergent decrypt: PBKDF2 + AES-256-GCM");

    // 5. AES-256-GCM decrypt
    // ring's open_in_place expects: ciphertext || tag  (in a single buffer)
    let unbound_key = UnboundKey::new(&AES_256_GCM, &key)?;
    let opening_key = LessSafeKey::new(unbound_key);
    let nonce = Nonce::assume_unique_for_key(nonce_bytes);

    let mut in_out = Vec::with_capacity(ciphertext.len() + TAG_LEN);
    in_out.extend_from_slice(ciphertext);
    in_out.extend_from_slice(tag_bytes);

    let plaintext_len = opening_key
        .open_in_place(nonce, Aad::empty(), &mut in_out)
        .map_err(|_| CryptoError::DecryptionFailed)?
        .len();

    in_out.truncate(plaintext_len);
    Ok(in_out)
}

// ---------------------------------------------------------------------------
// Version 2: caller-supplied key (derived by the storage service from a
// server secret — see `app/services/convergent_crypto.py`). The v1 key above
// is computable from data stored in the database; v2 keys are not.
// ---------------------------------------------------------------------------

/// A 32-byte convergent block key whose `Debug` output never reveals the key.
#[derive(Clone, zeroize::Zeroize, zeroize::ZeroizeOnDrop)]
pub struct ConvergentKey([u8; KEY_LEN]);

impl ConvergentKey {
    /// Parse a 64-char hex key (as sent in `x-convergent-key`).
    pub fn from_hex(hex: &str) -> Option<Self> {
        hex_to_bytes32(hex.trim()).map(ConvergentKey)
    }

    pub fn as_bytes(&self) -> &[u8; KEY_LEN] {
        &self.0
    }
}

impl std::fmt::Debug for ConvergentKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ConvergentKey([redacted])")
    }
}

const NONCE_LABEL_V2: &[u8] = b"ecs-dedup-nonce-v2\0";

/// v2 nonce: HMAC-SHA256(key, label || sha256(plaintext) || compressed)[:12].
/// Including the compression flag guarantees the (key, nonce) pair is never
/// reused for two different byte strings (raw vs zstd-compressed block).
fn derive_nonce_v2(key: &[u8; KEY_LEN], content_hash: &[u8; 32], compressed: bool) -> [u8; NONCE_LEN] {
    let signing_key = hmac::Key::new(hmac::HMAC_SHA256, key);
    let mut ctx = hmac::Context::with_key(&signing_key);
    ctx.update(NONCE_LABEL_V2);
    ctx.update(content_hash);
    ctx.update(if compressed { &[1u8] } else { &[0u8] });
    let tag = ctx.sign();
    let mut iv = [0u8; NONCE_LEN];
    iv.copy_from_slice(&tag.as_ref()[..NONCE_LEN]);
    iv
}

fn seal(key: &[u8; KEY_LEN], iv: [u8; NONCE_LEN], data: &[u8]) -> Result<Vec<u8>, CryptoError> {
    let sealing_key = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, key)?);
    let mut in_out = Vec::with_capacity(data.len() + TAG_LEN);
    in_out.extend_from_slice(data);
    sealing_key
        .seal_in_place_append_tag(Nonce::assume_unique_for_key(iv), Aad::empty(), &mut in_out)
        .map_err(|_| CryptoError::EncryptionFailed)?;

    let ct_len = in_out.len() - TAG_LEN;
    let mut output = Vec::with_capacity(NONCE_LEN + TAG_LEN + ct_len);
    output.extend_from_slice(&iv);
    output.extend_from_slice(&in_out[ct_len..]);
    output.extend_from_slice(&in_out[..ct_len]);
    Ok(output)
}

/// v2 convergent encryption with a caller-supplied key.
///
/// `content_hash_hex` is the SHA-256 of the original (uncompressed) plaintext;
/// `compressed` says whether `block_data` is the zstd-compressed form.
/// Output format is unchanged: `nonce(12) || tag(16) || ciphertext`.
#[instrument(skip(block_data, key), fields(data_len = block_data.len()))]
pub fn convergent_encrypt_with_key(
    block_data: &[u8],
    key: &ConvergentKey,
    content_hash_hex: &str,
    compressed: bool,
) -> Result<Vec<u8>, CryptoError> {
    let content_hash = hex_to_bytes32(content_hash_hex)
        .ok_or_else(|| CryptoError::RingError("Invalid block_hash_hex".into()))?;
    let iv = derive_nonce_v2(key.as_bytes(), &content_hash, compressed);
    debug!("Convergent encrypt v2: keyed AES-256-GCM");
    seal(key.as_bytes(), iv, block_data)
}

/// v2 convergent decryption with a caller-supplied key.
#[instrument(skip(encrypted_data, key), fields(data_len = encrypted_data.len()))]
pub fn convergent_decrypt_with_key(
    encrypted_data: &[u8],
    key: &ConvergentKey,
) -> Result<Vec<u8>, CryptoError> {
    if encrypted_data.len() < NONCE_LEN + TAG_LEN {
        return Err(CryptoError::InvalidCiphertext);
    }
    let nonce_bytes: [u8; NONCE_LEN] = encrypted_data[..NONCE_LEN]
        .try_into()
        .map_err(|_| CryptoError::InvalidCiphertext)?;
    let tag_bytes = &encrypted_data[NONCE_LEN..NONCE_LEN + TAG_LEN];
    let ciphertext = &encrypted_data[NONCE_LEN + TAG_LEN..];

    let opening_key = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, key.as_bytes())?);
    let mut in_out = Vec::with_capacity(ciphertext.len() + TAG_LEN);
    in_out.extend_from_slice(ciphertext);
    in_out.extend_from_slice(tag_bytes);

    let plaintext_len = opening_key
        .open_in_place(Nonce::assume_unique_for_key(nonce_bytes), Aad::empty(), &mut in_out)
        .map_err(|_| CryptoError::DecryptionFailed)?
        .len();
    in_out.truncate(plaintext_len);
    Ok(in_out)
}

/// Parse a 64-char hex string into a 32-byte array (fast lookup-table decoding).
fn hex_to_bytes32(hex: &str) -> Option<[u8; 32]> {
    if hex.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    let hex_bytes = hex.as_bytes();
    for i in 0..32 {
        let hi = hex_nibble(hex_bytes[i * 2])?;
        let lo = hex_nibble(hex_bytes[i * 2 + 1])?;
        out[i] = (hi << 4) | lo;
    }
    Some(out)
}

#[inline]
fn hex_nibble(c: u8) -> Option<u8> {
    match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        b'A'..=b'F' => Some(c - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_deterministic_encryption() {
        let data = b"Hello, dedup world!";
        let hash_hex = {
            let d = digest(&SHA256, data);
            d.as_ref().iter().map(|b| format!("{:02x}", b)).collect::<String>()
        };

        let enc1 = convergent_encrypt(data, &hash_hex, "user-1").unwrap();
        let enc2 = convergent_encrypt(data, &hash_hex, "user-1").unwrap();

        assert_eq!(enc1, enc2, "same data + user must produce identical ciphertext");
    }

    #[test]
    fn test_different_users_differ() {
        let data = b"Hello, dedup world!";
        let hash_hex = {
            let d = digest(&SHA256, data);
            d.as_ref().iter().map(|b| format!("{:02x}", b)).collect::<String>()
        };

        let enc1 = convergent_encrypt(data, &hash_hex, "user-1").unwrap();
        let enc2 = convergent_encrypt(data, &hash_hex, "user-2").unwrap();

        assert_ne!(enc1, enc2, "different users must produce different ciphertext");
    }

    #[test]
    fn test_output_format() {
        let data = b"test";
        let hash_hex = {
            let d = digest(&SHA256, data);
            d.as_ref().iter().map(|b| format!("{:02x}", b)).collect::<String>()
        };

        let enc = convergent_encrypt(data, &hash_hex, "u").unwrap();
        // nonce(12) + tag(16) + ciphertext(len(data))
        assert_eq!(enc.len(), NONCE_LEN + TAG_LEN + data.len());
    }

    #[test]
    fn test_encrypt_decrypt_roundtrip() {
        let data = b"Hello, convergent decryption!";
        let hash_hex = {
            let d = digest(&SHA256, data);
            d.as_ref().iter().map(|b| format!("{:02x}", b)).collect::<String>()
        };

        let encrypted = convergent_encrypt(data, &hash_hex, "user-1").unwrap();
        let decrypted = convergent_decrypt(&encrypted, &hash_hex, "user-1").unwrap();

        assert_eq!(decrypted, data, "decrypt must recover original plaintext");
    }

    #[test]
    fn test_decrypt_wrong_user_fails() {
        let data = b"secret data";
        let hash_hex = {
            let d = digest(&SHA256, data);
            d.as_ref().iter().map(|b| format!("{:02x}", b)).collect::<String>()
        };

        let encrypted = convergent_encrypt(data, &hash_hex, "user-1").unwrap();
        let result = convergent_decrypt(&encrypted, &hash_hex, "user-2");

        assert!(result.is_err(), "decryption with wrong user must fail");
    }

    #[test]
    fn test_decrypt_invalid_ciphertext() {
        let result = convergent_decrypt(b"too short", "a".repeat(64).as_str(), "u");
        assert!(result.is_err(), "too-short input must fail");
    }

    const V2_PYTHON_VECTOR: &str =
        "efba1e7c5e3aeb8bd3d1284dcdd270380b570368e775f8c2ce867072f69ed9de3029c37f4c";

    fn hex_of(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{:02x}", b)).collect()
    }

    #[test]
    fn test_v2_roundtrip_and_wrong_key() {
        let data = b"v2 keyed convergent block";
        let hash_hex = hex_of(digest(&SHA256, data).as_ref());
        let key = ConvergentKey::from_hex(&"11".repeat(32)).unwrap();
        let other = ConvergentKey::from_hex(&"22".repeat(32)).unwrap();

        let enc = convergent_encrypt_with_key(data, &key, &hash_hex, false).unwrap();
        assert_eq!(enc, convergent_encrypt_with_key(data, &key, &hash_hex, false).unwrap());
        assert_eq!(enc.len(), NONCE_LEN + TAG_LEN + data.len());
        assert_eq!(convergent_decrypt_with_key(&enc, &key).unwrap(), data);
        assert!(convergent_decrypt_with_key(&enc, &other).is_err());
    }

    #[test]
    fn test_v2_nonce_differs_when_compressed() {
        let hash_hex = "ab".repeat(32);
        let key = ConvergentKey::from_hex(&"33".repeat(32)).unwrap();
        let raw = convergent_encrypt_with_key(b"x", &key, &hash_hex, false).unwrap();
        let zst = convergent_encrypt_with_key(b"x", &key, &hash_hex, true).unwrap();
        assert_ne!(raw[..NONCE_LEN], zst[..NONCE_LEN]);
    }

    /// Cross-language vector: must match `convergent_crypto.encrypt_block_v2`
    /// in the storage service (key = 0x11*32, data = "v2 vector").
    #[test]
    fn test_v2_matches_python_vector() {
        let data = b"v2 vector";
        let hash_hex = hex_of(digest(&SHA256, data).as_ref());
        let key = ConvergentKey::from_hex(&"11".repeat(32)).unwrap();
        let enc = convergent_encrypt_with_key(data, &key, &hash_hex, false).unwrap();
        assert_eq!(hex_of(&enc), V2_PYTHON_VECTOR);
    }

    #[test]
    fn test_key_debug_is_redacted() {
        let key = ConvergentKey::from_hex(&"44".repeat(32)).unwrap();
        assert!(!format!("{:?}", key).contains("44"));
    }

    #[test]
    fn test_decrypt_large_block() {
        // Simulate a realistic block size (1MB)
        let data: Vec<u8> = (0..1_048_576).map(|i| (i % 256) as u8).collect();
        let hash_hex = {
            let d = digest(&SHA256, &data);
            d.as_ref().iter().map(|b| format!("{:02x}", b)).collect::<String>()
        };

        let encrypted = convergent_encrypt(&data, &hash_hex, "user-test").unwrap();
        let decrypted = convergent_decrypt(&encrypted, &hash_hex, "user-test").unwrap();

        assert_eq!(decrypted, data);
    }
}
