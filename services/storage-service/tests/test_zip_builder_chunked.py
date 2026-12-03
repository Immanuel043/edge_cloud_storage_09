"""ZIP downloads must include chunked and content-addressed (dedup) files."""

import hashlib
import os
import tempfile
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from app.services import convergent_crypto as cc
from app.services.encryption import encryption_service
from app.utils.zip_builder import _read_file_content

USER = "zip-user"


def _obj(**kw):
    base = dict(
        id="f1",
        user_id=USER,
        encryption_key=None,
        storage_type="chunked",
        object_path=None,
        storage_key=None,
        chunk_info={},
        file_metadata={},
        file_size=0,
    )
    base.update(kw)
    return SimpleNamespace(**base)


@pytest.mark.asyncio
async def test_chunked_file_is_included():
    file_key = encryption_service.generate_file_key()
    parts = [os.urandom(1000), os.urandom(700)]
    with tempfile.TemporaryDirectory() as d:
        paths = {}
        for i, p in enumerate(parts):
            path = os.path.join(d, f"c{i}")
            with open(path, "wb") as f:
                f.write(encryption_service.encrypt_chunk(p, file_key, i))
            paths[str(i)] = path
        obj = _obj(
            encryption_key=encryption_service.encrypt_key(file_key),
            chunk_info={"count": 2, "paths": paths},
            file_size=sum(map(len, parts)),
        )
        assert await _read_file_content(obj, encryption_service) == b"".join(parts)


@pytest.mark.asyncio
async def test_content_addressed_file_is_included():
    data = os.urandom(5000)
    h = hashlib.sha256(data).hexdigest()
    addr = cc.block_address(USER, h)
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, addr)
        with open(path, "wb") as f:
            f.write(cc.encrypt_block_v2(data, cc.block_key_v2(USER, addr), h))
        obj = _obj(
            storage_type="content_addressed",
            encryption_key=encryption_service.encrypt_key(encryption_service.generate_file_key()),
            chunk_info={
                "blocks": [{"hash": addr, "size": len(data), "offset": 0}],
                "stored_blocks": [{"hash": addr, "path": path, "size": len(data)}],
                "convergent_encryption": True,
                "convergent_key_version": 2,
            },
            file_size=len(data),
        )
        with patch(
            "app.services.rust_dataplane_client.get_rust_client",
            side_effect=RuntimeError("Rust unavailable"),
        ):
            assert await _read_file_content(obj, encryption_service) == data
