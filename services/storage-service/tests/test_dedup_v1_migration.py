"""v1 -> v2 convergent dedup migration (file-level part)."""

import hashlib
import os
import tempfile
from unittest.mock import MagicMock, patch

import pytest
import zstandard
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from app.services import cas_layout
from app.services import convergent_crypto as cc
from app.services.dedup_migration import BlockMigrationError, migrate_chunk_info, needs_migration

OWNER = "owner-user"
WRITER = "first-writer"  # cross-user dedup: block keyed by another user


def _sha(b):
    return hashlib.sha256(b).hexdigest()


def _write_v1(root, data, key_user, compressed=False):
    h = _sha(data)
    stored = zstandard.ZstdCompressor().compress(data) if compressed else data
    nonce = os.urandom(12)
    ct = AESGCM(cc.block_key_v1(key_user, h)).encrypt(nonce, stored, None)
    path = os.path.join(root, h[:2], h)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(nonce + ct[-16:] + ct[:-16])
    if compressed:
        open(path + cas_layout.ZST_SIDECAR, "wb").close()
    return h, path


async def _read(chunk_info, user, total):
    from app.routers.files import stream_chunked_range

    out = b""
    with patch(
        "app.services.rust_dataplane_client.get_rust_client",
        side_effect=RuntimeError("Rust unavailable"),
    ):
        async for part in stream_chunked_range(
            MagicMock(user_id=user, chunk_info=chunk_info), 0, total - 1, None, None
        ):
            out += part
    return out


def test_seal_matches_rust_vector():
    # Same vector as rust-data-plane crypto/convergent.rs::test_v2_matches_python_vector
    enc = cc.seal_block_v2(b"v2 vector", b"\x11" * 32, _sha(b"v2 vector"), False)
    assert enc.hex() == (
        "efba1e7c5e3aeb8bd3d1284dcdd270380b570368e775f8c2ce867072f69ed9de3029c37f4c"
    )


@pytest.mark.asyncio
async def test_migrates_owned_compressed_and_cross_user_blocks():
    a = os.urandom(4000)
    b = os.urandom(1000) + b"\0" * 50_000  # compressible
    c = os.urandom(3000)
    with tempfile.TemporaryDirectory() as root, patch.object(
        cas_layout.settings, "CAS_PATH", root, create=True
    ):
        ha, pa = _write_v1(root, a, OWNER)
        hb, _ = _write_v1(root, b, OWNER, compressed=True)
        hc, pc = _write_v1(root, c, WRITER)
        chunk_info = {
            "blocks": [
                {"hash": ha, "size": len(a), "offset": 0},
                {"hash": hb, "size": len(b), "offset": len(a)},
                {"hash": hc, "size": len(c), "offset": len(a) + len(b)},
                {"hash": ha, "size": len(a), "offset": len(a) + len(b) + len(c)},
            ],
            # hb is a reused block: not listed (older uploads)
            "stored_blocks": [
                {"hash": ha, "path": pa, "size": len(a)},
                {"hash": hc, "path": pc, "size": len(c)},
            ],
            "convergent_encryption": True,
        }
        plain = a + b + c + a
        assert needs_migration(chunk_info)

        with pytest.raises(BlockMigrationError):
            migrate_chunk_info(OWNER, chunk_info)  # hc needs WRITER's key

        mig = migrate_chunk_info(OWNER, chunk_info, lambda h: [WRITER] if h == hc else [])
        new = mig.chunk_info
        assert not needs_migration(new)
        assert new["convergent_key_version"] == 2
        assert [x["hash"] for x in new["blocks"]] == [
            cc.block_address(OWNER, h) for h in (ha, hb, hc, ha)
        ]
        assert mig.blocks[hb].compressed and not mig.blocks[ha].compressed
        assert chunk_info["blocks"][0]["hash"] == ha  # input untouched

        assert await _read(new, OWNER, len(plain)) == plain
        # Old v1 files are left for GC
        assert os.path.exists(pa)

        # Re-running on the original is idempotent on disk (files reused)
        again = migrate_chunk_info(OWNER, chunk_info, lambda h: [WRITER])
        assert again.written == 0


def test_dry_run_writes_nothing():
    data = os.urandom(2000)
    with tempfile.TemporaryDirectory() as root, patch.object(
        cas_layout.settings, "CAS_PATH", root, create=True
    ):
        h, p = _write_v1(root, data, OWNER)
        ci = {
            "blocks": [{"hash": h, "size": len(data), "offset": 0}],
            "stored_blocks": [{"hash": h, "path": p, "size": len(data)}],
            "convergent_encryption": True,
        }
        mig = migrate_chunk_info(OWNER, ci, dry_run=True)
        assert mig.written == 1
        assert not os.path.exists(cas_layout.cas_path(cc.block_address(OWNER, h)))


def test_tampered_block_is_rejected():
    data = os.urandom(2000)
    with tempfile.TemporaryDirectory() as root, patch.object(
        cas_layout.settings, "CAS_PATH", root, create=True
    ):
        h, p = _write_v1(root, data, OWNER)
        with open(p, "r+b") as f:
            f.seek(40)
            f.write(b"\xff")
        ci = {
            "blocks": [{"hash": h, "size": len(data), "offset": 0}],
            "stored_blocks": [{"hash": h, "path": p, "size": len(data)}],
            "convergent_encryption": True,
        }
        with pytest.raises(BlockMigrationError):
            migrate_chunk_info(OWNER, ci)
