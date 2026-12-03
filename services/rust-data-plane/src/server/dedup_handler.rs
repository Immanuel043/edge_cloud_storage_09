//! Handler for POST /dedup-chunk -- convergent encryption for dedup blocks.
//!
//! Receives a single block, verifies its hash, performs PBKDF2 key derivation,
//! optional Zstd compression, AES-256-GCM convergent encryption, and atomic
//! CAS write.  No SCM_RIGHTS / key FD needed (key is content-derived).

use crate::compression::ZstdCompressor;
use crate::crypto::convergent::{self, ConvergentKey};
use crate::server::response::ErrorResponse;
use crate::storage::atomic_writer::{AtomicWriter, WriteOptions};
use ring::digest::{digest, SHA256};
use serde::{Deserialize, Deserializer, Serialize};
use std::path::Path;
use tracing::{debug, error, info, instrument, warn};

/// Response for a successful /dedup-chunk request.
#[derive(Debug, Serialize)]
pub struct DedupChunkResponse {
    pub success: bool,
    pub encrypted_size: usize,
    pub was_compressed: bool,
    pub compression_ratio: Option<f64>,
}

/// Parsed headers for a dedup-chunk request.
#[derive(Debug)]
pub struct DedupChunkRequest {
    pub block_hash: String,
    pub user_id: String,
    pub cas_path: String,
    pub should_compress: bool,
    /// v2: key derived by the storage service from its server secret. When
    /// absent the legacy (v1, PBKDF2-from-content-hash) key is used.
    pub convergent_key: Option<ConvergentKey>,
}

/// Parse the optional `x-convergent-key` header value (64 hex chars).
fn parse_key(value: Option<&str>) -> Result<Option<ConvergentKey>, ErrorResponse> {
    match value {
        None => Ok(None),
        Some(v) => ConvergentKey::from_hex(v)
            .map(Some)
            .ok_or_else(|| ErrorResponse::bad_request("Invalid x-convergent-key".into())),
    }
}

fn de_opt_key<'de, D: Deserializer<'de>>(d: D) -> Result<Option<ConvergentKey>, D::Error> {
    let v: Option<String> = Option::deserialize(d)?;
    match v {
        None => Ok(None),
        Some(s) => ConvergentKey::from_hex(&s)
            .map(Some)
            .ok_or_else(|| serde::de::Error::custom("invalid convergent_key")),
    }
}

impl DedupChunkRequest {
    /// Parse from HTTP header map (hyper).  Returns Err(ErrorResponse) on missing headers.
    pub fn from_headers(headers: &hyper::HeaderMap) -> Result<Self, ErrorResponse> {
        let block_hash = get_header(headers, "x-block-hash")?;
        let user_id = get_header(headers, "x-user-id")?;
        let cas_path = get_header(headers, "x-cas-path")?;
        let should_compress = headers
            .get("x-should-compress")
            .and_then(|v| v.to_str().ok())
            .map(|v| v == "true" || v == "1")
            .unwrap_or(false);
        let convergent_key =
            parse_key(headers.get("x-convergent-key").and_then(|v| v.to_str().ok()))?;

        Ok(Self {
            block_hash,
            user_id,
            cas_path,
            should_compress,
            convergent_key,
        })
    }

    /// Parse from raw header lines (SCM server). Returns Err(ErrorResponse) on missing headers.
    pub fn from_raw_headers(headers: &[(String, String)]) -> Result<Self, ErrorResponse> {
        let find = |name: &str| -> Result<String, ErrorResponse> {
            headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| v.clone())
                .ok_or_else(|| ErrorResponse::bad_request(format!("Missing header: {}", name)))
        };

        let block_hash = find("x-block-hash")?;
        let user_id = find("x-user-id")?;
        let cas_path = find("x-cas-path")?;
        let should_compress = headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("x-should-compress"))
            .map(|(_, v)| v == "true" || v == "1")
            .unwrap_or(false);
        let convergent_key = parse_key(
            headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case("x-convergent-key"))
                .map(|(_, v)| v.as_str()),
        )?;

        Ok(Self {
            block_hash,
            user_id,
            cas_path,
            should_compress,
            convergent_key,
        })
    }
}

/// Core processing logic (shared between both server variants).
#[instrument(skip(block_data), fields(hash = %req.block_hash, cas = %req.cas_path, size = block_data.len()))]
pub fn process_dedup_chunk(
    req: &DedupChunkRequest,
    block_data: &[u8],
    compression_level: i32,
) -> Result<DedupChunkResponse, ErrorResponse> {
    // 1. Verify hash
    let computed = digest(&SHA256, block_data);
    let computed_hex = fast_hex_encode(computed.as_ref());

    if computed_hex != req.block_hash {
        error!(
            expected = %req.block_hash,
            computed = %computed_hex,
            "Block hash mismatch"
        );
        return Err(ErrorResponse::bad_request("Block hash mismatch".into()));
    }

    // 2. Optional compression
    let (data_to_encrypt, was_compressed, compression_ratio) = if req.should_compress {
        let compressor = ZstdCompressor::new(compression_level)
            .map_err(|e| ErrorResponse::internal_error(format!("Compressor init: {}", e)))?;
        match compressor.compress(block_data) {
            Ok(compressed) => {
                let ratio = block_data.len() as f64 / compressed.len() as f64;
                if compressed.len() < block_data.len() {
                    debug!(
                        original = block_data.len(),
                        compressed = compressed.len(),
                        ratio = ratio,
                        "Compression effective"
                    );
                    (compressed, true, Some(ratio))
                } else {
                    debug!("Compression not effective, using original");
                    (block_data.to_vec(), false, None)
                }
            }
            Err(e) => {
                debug!(error = %e, "Compression failed, using original");
                (block_data.to_vec(), false, None)
            }
        }
    } else {
        (block_data.to_vec(), false, None)
    };

    // 3. Convergent encryption (v2 keyed when the storage service supplied a key)
    let encrypted = match &req.convergent_key {
        Some(key) => convergent::convergent_encrypt_with_key(
            &data_to_encrypt,
            key,
            &req.block_hash,
            was_compressed,
        ),
        None => convergent::convergent_encrypt(&data_to_encrypt, &req.block_hash, &req.user_id),
    }
    .map_err(|e| ErrorResponse::internal_error(format!("Convergent encrypt: {}", e)))?;

    let encrypted_size = encrypted.len();

    // 4. Atomic write to CAS path
    let mut writer = AtomicWriter::new(WriteOptions::default());
    writer.write_atomic(Path::new(&req.cas_path), &encrypted).map_err(|e| {
        error!(error = %e, path = %req.cas_path, "Atomic CAS write failed");
        ErrorResponse::internal_error(format!("CAS write: {}", e))
    })?;

    info!(
        encrypted_size = encrypted_size,
        was_compressed = was_compressed,
        "Dedup chunk processed"
    );

    Ok(DedupChunkResponse {
        success: true,
        encrypted_size,
        was_compressed,
        compression_ratio,
    })
}

fn get_header(headers: &hyper::HeaderMap, name: &str) -> Result<String, ErrorResponse> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string())
        .ok_or_else(|| ErrorResponse::bad_request(format!("Missing header: {}", name)))
}

// ---------------------------------------------------------------------------
// POST /convergent-decrypt  -- convergent decryption for CAS streaming
// ---------------------------------------------------------------------------

/// Parsed headers for a convergent-decrypt request.
#[derive(Debug)]
pub struct DedupDecryptRequest {
    pub block_hash: String,
    pub user_id: String,
    pub was_compressed: bool,
    /// v2 key (see `DedupChunkRequest::convergent_key`).
    pub convergent_key: Option<ConvergentKey>,
}

impl DedupDecryptRequest {
    /// Parse from HTTP header map (hyper).
    pub fn from_headers(headers: &hyper::HeaderMap) -> Result<Self, ErrorResponse> {
        let block_hash = get_header(headers, "x-block-hash")?;
        let user_id = get_header(headers, "x-user-id")?;
        let was_compressed = headers
            .get("x-was-compressed")
            .and_then(|v| v.to_str().ok())
            .map(|v| v == "true" || v == "1")
            .unwrap_or(false);
        let convergent_key =
            parse_key(headers.get("x-convergent-key").and_then(|v| v.to_str().ok()))?;

        Ok(Self { block_hash, user_id, was_compressed, convergent_key })
    }

    /// Parse from raw header lines (SCM server).
    pub fn from_raw_headers(headers: &[(String, String)]) -> Result<Self, ErrorResponse> {
        let find = |name: &str| -> Result<String, ErrorResponse> {
            headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| v.clone())
                .ok_or_else(|| ErrorResponse::bad_request(format!("Missing header: {}", name)))
        };

        let block_hash = find("x-block-hash")?;
        let user_id = find("x-user-id")?;
        let was_compressed = headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("x-was-compressed"))
            .map(|(_, v)| v == "true" || v == "1")
            .unwrap_or(false);
        let convergent_key = parse_key(
            headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case("x-convergent-key"))
                .map(|(_, v)| v.as_str()),
        )?;

        Ok(Self { block_hash, user_id, was_compressed, convergent_key })
    }
}

/// Core decryption logic (shared between both server variants).
#[instrument(skip(encrypted_data), fields(hash = %req.block_hash, size = encrypted_data.len()))]
pub fn process_dedup_decrypt(
    req: &DedupDecryptRequest,
    encrypted_data: &[u8],
) -> Result<Vec<u8>, ErrorResponse> {
    // 1. Convergent decryption (PBKDF2 key derivation + AES-256-GCM)
    let mut plaintext = match &req.convergent_key {
        Some(key) => convergent::convergent_decrypt_with_key(encrypted_data, key),
        None => convergent::convergent_decrypt(encrypted_data, &req.block_hash, &req.user_id),
    }
    .map_err(|e| ErrorResponse::internal_error(format!("Convergent decrypt: {}", e)))?;

    // 2. Zstd decompression — auto-detect via magic bytes as safety net.
    //    The was_compressed flag in stored_blocks metadata can be wrong for
    //    pre-existing CAS blocks (see Fix 21). Always check for zstd magic
    //    (0x28B52FFD) after decryption to avoid silent data corruption.
    const ZSTD_MAGIC: [u8; 4] = [0x28, 0xB5, 0x2F, 0xFD];
    let looks_compressed = plaintext.len() >= 4 && plaintext[..4] == ZSTD_MAGIC;

    if looks_compressed && !req.was_compressed {
        warn!(
            "Block has zstd magic but was_compressed=false — auto-decompressing (Fix 21 safety net)"
        );
    }

    if req.was_compressed || looks_compressed {
        let compressor = ZstdCompressor::new(3)
            .map_err(|e| ErrorResponse::internal_error(format!("Decompressor init: {}", e)))?;
        plaintext = compressor.decompress(&plaintext)
            .map_err(|e| ErrorResponse::internal_error(format!("Zstd decompress: {}", e)))?;
    }

    info!(
        plaintext_size = plaintext.len(),
        was_compressed = req.was_compressed,
        auto_detected = looks_compressed && !req.was_compressed,
        "Dedup block decrypted"
    );

    Ok(plaintext)
}

// ---------------------------------------------------------------------------
// Fast hex encoding helper
// ---------------------------------------------------------------------------

const HEX_TABLE: &[u8; 16] = b"0123456789abcdef";

fn fast_hex_encode(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        s.push(HEX_TABLE[(b >> 4) as usize] as char);
        s.push(HEX_TABLE[(b & 0x0f) as usize] as char);
    }
    s
}

// ---------------------------------------------------------------------------
// POST /dedup-chunk-batch  -- batch convergent encryption for multiple blocks
// ---------------------------------------------------------------------------

/// A single block descriptor within a batch request.
#[derive(Debug, Deserialize)]
pub struct BatchBlockDescriptor {
    pub block_hash: String,
    pub cas_path: String,
    pub offset: usize,
    pub length: usize,
    /// v2 per-block key (hex). Absent => legacy v1 key schedule.
    #[serde(default, deserialize_with = "de_opt_key")]
    pub convergent_key: Option<ConvergentKey>,
}

/// JSON body for `POST /dedup-chunk-batch`.
#[derive(Debug, Deserialize)]
pub struct BatchDedupRequest {
    pub user_id: String,
    pub should_compress: bool,
    pub blocks: Vec<BatchBlockDescriptor>,
}

/// Per-block result within a batch response.
#[derive(Debug, Serialize)]
pub struct BatchBlockResult {
    pub block_hash: String,
    pub success: bool,
    pub encrypted_size: usize,
    pub was_compressed: bool,
    pub compression_ratio: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Response for `POST /dedup-chunk-batch`.
#[derive(Debug, Serialize)]
pub struct BatchDedupResponse {
    pub success: bool,
    pub total: usize,
    pub succeeded: usize,
    pub failed: usize,
    pub results: Vec<BatchBlockResult>,
}

/// Process multiple dedup blocks from a single request body.
///
/// The request body contains all block data concatenated; each
/// `BatchBlockDescriptor` specifies `offset` and `length` to slice
/// the body into individual blocks.
#[instrument(skip(body_data), fields(blocks = batch.blocks.len(), body_len = body_data.len()))]
pub fn process_dedup_chunk_batch(
    batch: &BatchDedupRequest,
    body_data: &[u8],
    compression_level: i32,
) -> BatchDedupResponse {
    let total = batch.blocks.len();
    let mut results = Vec::with_capacity(total);
    let mut succeeded = 0usize;

    for block in &batch.blocks {
        // Bounds check
        if block.offset + block.length > body_data.len() {
            results.push(BatchBlockResult {
                block_hash: block.block_hash.clone(),
                success: false,
                encrypted_size: 0,
                was_compressed: false,
                compression_ratio: None,
                error: Some(format!(
                    "block offset+length ({} + {}) exceeds body size ({})",
                    block.offset, block.length, body_data.len()
                )),
            });
            continue;
        }

        let block_data = &body_data[block.offset..block.offset + block.length];

        let req = DedupChunkRequest {
            block_hash: block.block_hash.clone(),
            user_id: batch.user_id.clone(),
            cas_path: block.cas_path.clone(),
            should_compress: batch.should_compress,
            convergent_key: block.convergent_key.clone(),
        };

        match process_dedup_chunk(&req, block_data, compression_level) {
            Ok(resp) => {
                succeeded += 1;
                results.push(BatchBlockResult {
                    block_hash: block.block_hash.clone(),
                    success: true,
                    encrypted_size: resp.encrypted_size,
                    was_compressed: resp.was_compressed,
                    compression_ratio: resp.compression_ratio,
                    error: None,
                });
            }
            Err(e) => {
                results.push(BatchBlockResult {
                    block_hash: block.block_hash.clone(),
                    success: false,
                    encrypted_size: 0,
                    was_compressed: false,
                    compression_ratio: None,
                    error: Some(e.message),
                });
            }
        }
    }

    info!(total, succeeded, failed = total - succeeded, "Batch dedup completed");

    BatchDedupResponse {
        success: succeeded == total,
        total,
        succeeded,
        failed: total - succeeded,
        results,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req_for(data: &[u8], cas_path: &str, key: Option<ConvergentKey>) -> DedupChunkRequest {
        DedupChunkRequest {
            block_hash: fast_hex_encode(digest(&SHA256, data).as_ref()),
            user_id: "user-1".into(),
            cas_path: cas_path.into(),
            should_compress: true,
            convergent_key: key,
        }
    }

    #[test]
    fn v2_keyed_chunk_roundtrip_with_compression() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("blk");
        let data = vec![7u8; 256 * 1024]; // compressible
        let key = ConvergentKey::from_hex(&"5a".repeat(32)).unwrap();

        let req = req_for(&data, path.to_str().unwrap(), Some(key.clone()));
        let resp = process_dedup_chunk(&req, &data, 3).unwrap();
        assert!(resp.was_compressed);

        let stored = std::fs::read(&path).unwrap();
        let dec = DedupDecryptRequest {
            block_hash: "ff".repeat(32), // address — not used for v2 key derivation
            user_id: "user-1".into(),
            was_compressed: true,
            convergent_key: Some(key),
        };
        assert_eq!(process_dedup_decrypt(&dec, &stored).unwrap(), data);

        // Without the server-derived key (legacy v1 schedule) the block is unreadable.
        let legacy = DedupDecryptRequest { convergent_key: None, ..dec };
        assert!(process_dedup_decrypt(&legacy, &stored).is_err());
    }

    #[test]
    fn invalid_key_header_rejected() {
        let mut headers = hyper::HeaderMap::new();
        headers.insert("x-block-hash", "00".repeat(32).parse().unwrap());
        headers.insert("x-user-id", "u".parse().unwrap());
        headers.insert("x-cas-path", "/tmp/x".parse().unwrap());
        headers.insert("x-convergent-key", "nothex".parse().unwrap());
        assert!(DedupChunkRequest::from_headers(&headers).is_err());
    }

    #[test]
    fn batch_descriptor_parses_optional_key() {
        let json = format!(
            r#"{{"user_id":"u","should_compress":false,"blocks":[
                {{"block_hash":"a","cas_path":"p","offset":0,"length":1,"convergent_key":"{}"}},
                {{"block_hash":"b","cas_path":"q","offset":1,"length":1}}]}}"#,
            "01".repeat(32)
        );
        let batch: BatchDedupRequest = serde_json::from_str(&json).unwrap();
        assert!(batch.blocks[0].convergent_key.is_some());
        assert!(batch.blocks[1].convergent_key.is_none());
        assert!(!format!("{:?}", batch).contains(&"01".repeat(32)));
    }
}
