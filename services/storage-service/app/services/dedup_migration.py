"""Re-encrypt legacy (v1) convergent dedup blocks under the v2 key schedule.

v1 block keys were PBKDF2(plaintext hash, salt derived from the user id): anyone
with database read access could decrypt every dedup block. v2 keys and storage
addresses are HMACs under a server secret (see ``convergent_crypto``).

``migrate_chunk_info`` rewrites the blocks of one CAS ``chunk_info`` and returns
the new ``chunk_info``; it never deletes anything. Old v1 files are removed by
the normal dedup GC once no ``file_block_mappings`` reference them.
"""

from __future__ import annotations

import copy
import hashlib
import logging
import os
import tempfile
from dataclasses import dataclass, field
from typing import Callable, Dict, Iterable, List, Optional, Tuple

import zstandard

from . import cas_layout
from . import convergent_crypto as cc

logger = logging.getLogger(__name__)

_ZSTD_MAGIC = b"\x28\xb5\x2f\xfd"
_MAX_BLOCK = 64 * 1024 * 1024


class BlockMigrationError(Exception):
    """A v1 block could not be decrypted/verified with any candidate key."""

    def __init__(self, message: str, content_hash: str = "", key_not_found: bool = False):
        super().__init__(message)
        self.content_hash = content_hash
        self.key_not_found = key_not_found


@dataclass
class MigratedBlock:
    old_hash: str
    address: str
    path: str
    size: int
    compressed: bool
    encrypted_size: int
    written: bool


@dataclass
class ChunkInfoMigration:
    chunk_info: dict
    blocks: Dict[str, MigratedBlock] = field(default_factory=dict)

    @property
    def written(self) -> int:
        return sum(1 for b in self.blocks.values() if b.written)


def needs_migration(chunk_info: Optional[dict]) -> bool:
    return (
        cas_layout.is_cas(chunk_info)
        and bool(chunk_info.get("convergent_encryption"))
        and cc.key_version(chunk_info) < cc.CONVERGENT_KEY_VERSION
    )


def _open_v1(
    encrypted: bytes, content_hash: str, user_ids: Iterable[str], hint_compressed: bool
) -> Tuple[bytes, bool]:
    """Return (on-disk plaintext form, compressed) after verifying the content hash.

    ``user_ids`` are tried in order: v1 blocks were keyed by whichever user first
    wrote the CAS file, which with cross-user dedup may not be the file's owner.
    """
    for uid in user_ids:
        try:
            stored = cc.decrypt_block(encrypted, cc.block_key_v1(uid, content_hash))
        except Exception:
            continue
        candidates = [(stored, False)]
        if hint_compressed or stored[:4] == _ZSTD_MAGIC:
            try:
                plain = zstandard.ZstdDecompressor().decompress(stored, max_output_size=_MAX_BLOCK)
                candidates.insert(0 if hint_compressed else 1, (plain, True))
            except zstandard.ZstdError:
                pass
        for plain, compressed in candidates:
            if hashlib.sha256(plain).hexdigest() == content_hash:
                return stored, compressed
        raise BlockMigrationError(
            f"block {content_hash[:12]} decrypted but hash mismatch", content_hash
        )
    raise BlockMigrationError(
        f"block {content_hash[:12]}: no candidate key decrypts it",
        content_hash,
        key_not_found=True,
    )


def _atomic_write(path: str, data: bytes) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".mig-")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def migrate_chunk_info(
    user_id,
    chunk_info: dict,
    extra_key_users: Callable[[str], List[str]] = lambda _h: [],
    dry_run: bool = False,
) -> ChunkInfoMigration:
    """Re-encrypt every block of a v1 CAS ``chunk_info`` for ``user_id``.

    ``extra_key_users(content_hash)`` lists other users whose v1 key may have
    written the block (cross-user dedup). Raises ``BlockMigrationError`` if any
    block cannot be recovered; nothing is changed in the DB in that case and
    the already-written v2 files are harmless (unreferenced, same content).
    """
    if not needs_migration(chunk_info):
        raise ValueError("chunk_info is not a v1 convergent CAS file")

    uid = str(user_id)
    block_map = cas_layout.stored_block_map(chunk_info)
    result = ChunkInfoMigration(chunk_info={})

    for block in chunk_info["blocks"]:
        h = block["hash"]
        if h in result.blocks:
            continue
        entry = cas_layout.resolve_stored_block(block_map, h)
        with open(entry["path"], "rb") as f:
            encrypted = f.read()
        users = [uid] + [u for u in extra_key_users(h) if str(u) != uid]
        stored, compressed = _open_v1(
            encrypted, h, [str(u) for u in users], bool(entry.get("was_compressed"))
        )

        addr = cc.block_address(uid, h)
        path = cas_layout.cas_path(addr)
        sealed = cc.seal_block_v2(stored, cc.block_key_v2(uid, addr), h, compressed)
        written = False
        if not os.path.exists(path):
            if not dry_run:
                _atomic_write(path, sealed)
                cas_layout.mark_compression(path, compressed)
            written = True
        result.blocks[h] = MigratedBlock(
            old_hash=h,
            address=addr,
            path=path,
            size=block["size"],
            compressed=compressed,
            encrypted_size=len(sealed),
            written=written,
        )

    new = copy.deepcopy(chunk_info)
    for b in new["blocks"]:
        b["hash"] = result.blocks[b["hash"]].address
    new["stored_blocks"] = [
        {
            "hash": mb.address,
            "path": mb.path,
            "size": mb.size,
            "plaintext_size": mb.size,
            "encrypted_size": mb.encrypted_size,
            "was_compressed": mb.compressed,
        }
        for mb in result.blocks.values()
    ]
    new["convergent_key_version"] = cc.CONVERGENT_KEY_VERSION
    result.chunk_info = new
    return result
