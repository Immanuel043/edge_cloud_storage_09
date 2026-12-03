"""
Convergent (dedup) block encryption — key schedules and Python reference implementation.

Version 1 (legacy, read-only)
    key   = PBKDF2-SHA256(sha256(plaintext), sha256("dedup_user_<id>_salt"), 100k)
    addr  = sha256(plaintext)                     (stored in DB / CAS path)
    Every input is stored in the database, so anyone with a DB dump plus the
    CAS directory can decrypt v1 blocks. Kept only so existing files stay readable.

Version 2 (all new uploads)
    secret = DEDUP_CONVERGENT_SECRET, or HKDF(storage master key)   (never stored)
    addr   = HMAC-SHA256(secret, "ecs-dedup-addr-v2" 0 user_id 0 sha256(plaintext))
    key    = HMAC-SHA256(secret, "ecs-dedup-key-v2"  0 user_id 0 addr)
    nonce  = HMAC-SHA256(key, "ecs-dedup-nonce-v2" 0 sha256(plaintext) || compressed)[:12]

    * Keys cannot be computed without the server secret.
    * The DB/CAS no longer contain plaintext hashes (no "does the server hold file X"
      confirmation), and blocks are addressed per user, so two users with the same
      content never share (and overwrite / mis-decrypt) a CAS file.
    * Dedup still works within a user's own files (same user + content -> same addr).

On-disk layout is identical for both versions: nonce(12) || tag(16) || ciphertext.
The Rust data plane (`crypto/convergent.rs`) must derive the same nonce.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import logging
from functools import lru_cache
from typing import Optional

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from ..config import settings

logger = logging.getLogger(__name__)

CONVERGENT_KEY_VERSION = 2
NONCE_LEN = 12
TAG_LEN = 16

_ADDR_LABEL = b"ecs-dedup-addr-v2\x00"
_KEY_LABEL = b"ecs-dedup-key-v2\x00"
_NONCE_LABEL = b"ecs-dedup-nonce-v2\x00"


@lru_cache(maxsize=1)
def _dedup_secret() -> bytes:
    override = getattr(settings, "DEDUP_CONVERGENT_SECRET", None)
    if override:
        secret = base64.b64decode(override)
        if len(secret) < 32:
            raise RuntimeError("DEDUP_CONVERGENT_SECRET must decode to at least 32 bytes")
        return secret

    from .encryption import MASTER_KEY

    return HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=b"edge-cloud-storage-dedup-v2",
        info=b"convergent-dedup-secret",
    ).derive(MASTER_KEY)


def key_version(chunk_info: Optional[dict]) -> int:
    """Convergent key version of a CAS file (files without the field are v1)."""
    try:
        return int((chunk_info or {}).get("convergent_key_version", 1))
    except (TypeError, ValueError):
        return 1


def _uid(user_id) -> bytes:
    return str(user_id).encode("utf-8")


def block_address(user_id, content_hash_hex: str) -> str:
    """v2 storage address (hex) for a block: keyed, per-user."""
    msg = _ADDR_LABEL + _uid(user_id) + b"\x00" + bytes.fromhex(content_hash_hex)
    return hmac.new(_dedup_secret(), msg, hashlib.sha256).hexdigest()


def block_key_v2(user_id, address_hex: str) -> bytes:
    msg = _KEY_LABEL + _uid(user_id) + b"\x00" + bytes.fromhex(address_hex)
    return hmac.new(_dedup_secret(), msg, hashlib.sha256).digest()


def block_key_v1(user_id, content_hash_hex: str) -> bytes:
    """Legacy key schedule — only for reading existing v1 blocks."""
    salt = hashlib.sha256(f"dedup_user_{user_id}_salt".encode()).digest()
    return hashlib.pbkdf2_hmac("sha256", bytes.fromhex(content_hash_hex), salt, 100000, dklen=32)


def block_key(user_id, block_hash: str, version: int) -> bytes:
    """Key for a stored block. `block_hash` is the stored hash (v1: content, v2: address)."""
    if version >= 2:
        return block_key_v2(user_id, block_hash)
    return block_key_v1(user_id, block_hash)


def nonce_v2(key: bytes, content_hash_hex: str, compressed: bool) -> bytes:
    msg = _NONCE_LABEL + bytes.fromhex(content_hash_hex) + (b"\x01" if compressed else b"\x00")
    return hmac.new(key, msg, hashlib.sha256).digest()[:NONCE_LEN]


def seal_block_v2(
    stored: bytes, key: bytes, content_hash_hex: str, compressed: bool = False
) -> bytes:
    """Encrypt the on-disk form of a block (zstd frame if ``compressed``).

    Byte-identical to the Rust data plane. Returns nonce || tag || ciphertext.
    """
    nonce = nonce_v2(key, content_hash_hex, compressed)
    ct_tag = AESGCM(key).encrypt(nonce, stored, None)
    return nonce + ct_tag[-TAG_LEN:] + ct_tag[:-TAG_LEN]


def encrypt_block_v2(plaintext: bytes, key: bytes, content_hash_hex: str) -> bytes:
    """Python fallback encrypt (no compression). Returns nonce || tag || ciphertext."""
    return seal_block_v2(plaintext, key, content_hash_hex, compressed=False)


def decrypt_block(encrypted: bytes, key: bytes) -> bytes:
    """Decrypt nonce || tag || ciphertext (both versions). Does NOT decompress."""
    if len(encrypted) < NONCE_LEN + TAG_LEN:
        raise ValueError("Convergent block too short")
    nonce = encrypted[:NONCE_LEN]
    tag = encrypted[NONCE_LEN : NONCE_LEN + TAG_LEN]
    ct = encrypted[NONCE_LEN + TAG_LEN :]
    return AESGCM(key).decrypt(nonce, ct + tag, None)
