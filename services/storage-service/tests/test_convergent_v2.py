"""Tests for convergent (dedup) encryption v2: server-secret keys + keyed addresses."""

import hashlib
import os
import tempfile
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
import zstandard

from app.services import convergent_crypto as cc

USER_A = "user-a"
USER_B = "user-b"


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _file_obj(user_id, chunk_info):
    obj = MagicMock()
    obj.user_id = user_id
    obj.chunk_info = chunk_info
    return obj


async def _collect(gen):
    out = b""
    async for part in gen:
        out += part
    return out


# ---------------------------------------------------------------------------
# Key schedule
# ---------------------------------------------------------------------------


def test_address_is_keyed_and_per_user():
    h = _sha(b"same content")
    a1 = cc.block_address(USER_A, h)
    assert a1 == cc.block_address(USER_A, h)  # deterministic -> dedup still works
    assert a1 != h  # plaintext hash is not stored
    assert a1 != cc.block_address(USER_B, h)  # users never share a CAS file
    assert len(a1) == 64


def test_v2_key_depends_on_server_secret():
    addr = cc.block_address(USER_A, _sha(b"x"))
    k1 = cc.block_key_v2(USER_A, addr)
    cc._dedup_secret.cache_clear()
    try:
        with patch.object(
            cc.settings, "DEDUP_CONVERGENT_SECRET", "QUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUE="
        ):
            assert cc.block_key_v2(USER_A, addr) != k1
    finally:
        cc._dedup_secret.cache_clear()
    assert cc.block_key_v2(USER_A, addr) == k1


def test_short_override_secret_rejected():
    cc._dedup_secret.cache_clear()
    try:
        with patch.object(cc.settings, "DEDUP_CONVERGENT_SECRET", "c2hvcnQ="):
            with pytest.raises(RuntimeError):
                cc.block_address(USER_A, _sha(b"x"))
    finally:
        cc._dedup_secret.cache_clear()


def test_v2_roundtrip_and_v1_key_cannot_decrypt():
    data = os.urandom(4096)
    h = _sha(data)
    addr = cc.block_address(USER_A, h)
    key = cc.block_key_v2(USER_A, addr)
    enc = cc.encrypt_block_v2(data, key, h)
    assert enc == cc.encrypt_block_v2(data, key, h)
    assert cc.decrypt_block(enc, cc.block_key(USER_A, addr, 2)) == data
    with pytest.raises(Exception):
        cc.decrypt_block(enc, cc.block_key_v1(USER_A, addr))


def test_key_version_defaults_to_legacy():
    assert cc.key_version(None) == 1
    assert cc.key_version({"convergent_encryption": True}) == 1
    assert cc.key_version({"convergent_key_version": 2}) == 2


# ---------------------------------------------------------------------------
# Read path (files.stream_chunked_range) — Python fallback
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("compressed", [False, True])
async def test_stream_chunked_range_reads_v2_blocks(compressed):
    from app.routers.files import stream_chunked_range

    plaintext = os.urandom(30_000) + b"\0" * 30_000
    stored = zstandard.ZstdCompressor().compress(plaintext) if compressed else plaintext
    h = _sha(plaintext)
    addr = cc.block_address(USER_A, h)
    key = cc.block_key_v2(USER_A, addr)
    # Mirrors Rust: nonce covers the compressed flag
    nonce = cc.nonce_v2(key, h, compressed)
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    ct = AESGCM(key).encrypt(nonce, stored, None)
    blob = nonce + ct[-16:] + ct[:-16]

    with tempfile.NamedTemporaryFile(delete=False) as f:
        f.write(blob)
        path = f.name
    try:
        chunk_info = {
            "blocks": [{"hash": addr, "size": len(plaintext), "offset": 0}],
            "stored_blocks": [
                {"hash": addr, "path": path, "size": len(plaintext), "was_compressed": compressed}
            ],
            "version": 2,
            "convergent_encryption": True,
            "convergent_key_version": 2,
        }
        with patch(
            "app.services.rust_dataplane_client.get_rust_client",
            side_effect=RuntimeError("Rust unavailable"),
        ):
            out = await _collect(
                stream_chunked_range(
                    _file_obj(USER_A, chunk_info), 0, len(plaintext) - 1, None, None
                )
            )
        assert out == plaintext

        # Another user cannot read it (different key), even with the same chunk_info.
        with patch(
            "app.services.rust_dataplane_client.get_rust_client",
            side_effect=RuntimeError("Rust unavailable"),
        ):
            with pytest.raises(Exception):
                await _collect(
                    stream_chunked_range(
                        _file_obj(USER_B, chunk_info), 0, len(plaintext) - 1, None, None
                    )
                )
    finally:
        os.unlink(path)


@pytest.mark.asyncio
async def test_rust_client_receives_v2_key_only_for_v2_files():
    from app.routers.files import stream_chunked_range

    plaintext = b"hello v2"
    addr = cc.block_address(USER_A, _sha(plaintext))
    with tempfile.NamedTemporaryFile(delete=False) as f:
        f.write(b"\0" * 40)
        path = f.name
    try:
        for version, expect_key in ((2, cc.block_key_v2(USER_A, addr)), (1, None)):
            chunk_info = {
                "blocks": [{"hash": addr, "size": len(plaintext), "offset": 0}],
                "stored_blocks": [{"hash": addr, "path": path, "size": len(plaintext)}],
                "convergent_encryption": True,
                "convergent_key_version": version,
            }
            rust = MagicMock()
            rust.convergent_decrypt = AsyncMock(return_value=plaintext)
            with patch("app.services.rust_dataplane_client.get_rust_client", return_value=rust):
                out = await _collect(
                    stream_chunked_range(
                        _file_obj(USER_A, chunk_info), 0, len(plaintext) - 1, None, None
                    )
                )
            assert out == plaintext
            assert rust.convergent_decrypt.call_args.kwargs["key"] == expect_key
    finally:
        os.unlink(path)


# ---------------------------------------------------------------------------
# Write path (deduplication_enhanced)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_python_fallback_store_writes_v2_block():
    from app.services.deduplication_enhanced import EnhancedDeduplicationService

    svc = EnhancedDeduplicationService()
    data = os.urandom(10_000)
    h = _sha(data)
    addr = cc.block_address(USER_A, h)
    key = cc.block_key_v2(USER_A, addr)
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, addr[:2], addr)
        with patch.object(svc, "_store_encrypted_block", wraps=svc._store_encrypted_block):
            with patch(
                "app.services.deduplication_enhanced.settings.RUST_DATAPLANE_ENABLED", False
            ):
                res = await svc._store_encrypted_block(data, h, USER_A, path, key=key)
        assert res["success"]
        with open(path, "rb") as f:
            assert cc.decrypt_block(f.read(), key) == data


@pytest.mark.asyncio
async def test_dedup_analysis_uses_keyed_addresses():
    from app.services.deduplication_enhanced import EnhancedDeduplicationService

    svc = EnhancedDeduplicationService()
    svc.bloom_enabled = False
    data = os.urandom(300_000)

    db = MagicMock()
    db.execute = AsyncMock(return_value=[])

    res = await svc.deduplicate_before_encryption(data, "f.bin", USER_A, db, keyed_addresses=True)
    assert res["new_blocks"]
    for nb in res["new_blocks"]:
        assert nb["content_hash"] == _sha(nb["data"])
        assert nb["hash"] == cc.block_address(USER_A, nb["content_hash"])
    # Persisted block list carries only addresses, never plaintext hashes
    for b in res["blocks"]:
        assert "content_hash" not in b
        assert b["hash"] != _sha(data[b["offset"] : b["offset"] + b["size"]])

    legacy = await svc.deduplicate_before_encryption(data, "f.bin", USER_A, db)
    assert [b["hash"] for b in legacy["blocks"]] == [
        _sha(data[b["offset"] : b["offset"] + b["size"]]) for b in legacy["blocks"]
    ]


def test_batch_manifest_includes_hex_key():
    import json

    from app.services.rust_dataplane_client import _build_batch_manifest

    key = b"\x01" * 32
    line, size = _build_batch_manifest(
        [
            {"block_data": b"ab", "block_hash": "h1", "cas_path": "p1", "convergent_key": key},
            {"block_data": b"c", "block_hash": "h2", "cas_path": "p2"},
        ],
        USER_A,
        True,
    )
    manifest = json.loads(line)
    assert manifest["blocks"][0]["convergent_key"] == key.hex()
    assert "convergent_key" not in manifest["blocks"][1]
    assert size == 3
