"""CAS files that reuse blocks from earlier uploads must stay readable.

``stored_blocks`` used to hold only the blocks written by that upload, so a
re-upload sharing blocks with an earlier file raised "Block ... not found".
"""

import hashlib
import os
import tempfile
from unittest.mock import MagicMock, patch

import pytest
import zstandard

from app.services import cas_layout
from app.services import convergent_crypto as cc

USER = "reuse-user"


def _write_v2_block(root, data, compressed=False):
    h = hashlib.sha256(data).hexdigest()
    addr = cc.block_address(USER, h)
    key = cc.block_key_v2(USER, addr)
    stored = zstandard.ZstdCompressor().compress(data) if compressed else data
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    nonce = cc.nonce_v2(key, h, compressed)
    ct = AESGCM(key).encrypt(nonce, stored, None)
    path = os.path.join(root, addr[:2], addr)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(nonce + ct[-16:] + ct[:-16])
    if compressed:
        open(path + cas_layout.ZST_SIDECAR, "wb").close()
    return addr, path


@pytest.mark.asyncio
@pytest.mark.parametrize("compressed", [False, True])
async def test_reused_block_not_in_stored_blocks_is_read(compressed):
    from app.routers.files import stream_chunked_range

    new = os.urandom(3000)
    reused = os.urandom(2000) + b"\0" * 20000
    with tempfile.TemporaryDirectory() as root:
        new_addr, new_path = _write_v2_block(root, new)
        reused_addr, _ = _write_v2_block(root, reused, compressed)
        chunk_info = {
            "blocks": [
                {"hash": new_addr, "size": len(new), "offset": 0},
                {"hash": reused_addr, "size": len(reused), "offset": len(new)},
            ],
            # Only the newly written block, as older uploads recorded it.
            "stored_blocks": [{"hash": new_addr, "path": new_path, "size": len(new)}],
            "convergent_encryption": True,
            "convergent_key_version": 2,
        }
        obj = MagicMock(user_id=USER, chunk_info=chunk_info)
        total = len(new) + len(reused)
        with (
            patch.object(cas_layout.settings, "CAS_PATH", root, create=True),
            patch(
                "app.services.rust_dataplane_client.get_rust_client",
                side_effect=RuntimeError("Rust unavailable"),
            ),
        ):
            out = b""
            async for part in stream_chunked_range(obj, 0, total - 1, None, None):
                out += part
        assert out == new + reused


def test_resolve_stored_block_prefers_recorded_entry():
    entry = {"hash": "ab" * 32, "path": "/x", "was_compressed": True}
    assert cas_layout.resolve_stored_block({entry["hash"]: entry}, entry["hash"]) is entry


def test_mark_compression_clears_stale_sidecar():
    from app.services.deduplication_enhanced import _mark_compression

    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "blk")
        _mark_compression(p, True)
        assert cas_layout.is_compressed_on_disk(p)
        _mark_compression(p, False)
        assert not cas_layout.is_compressed_on_disk(p)
