"""On-disk layout of content-addressed (dedup) blocks.

Lightweight on purpose: imported by every CAS reader (download, preview,
transcoder, ZIP, scripts) without pulling in the dedup service.

``chunk_info["stored_blocks"]`` historically held only the blocks *written* by
that upload. Blocks reused from earlier uploads were listed in ``blocks`` but
not in ``stored_blocks``, so readers must fall back to the CAS address.
"""

import os
from typing import Dict, Optional

from ..config import settings

ZST_SIDECAR = ".zst"


def cas_root() -> str:
    return getattr(settings, "CAS_PATH", "/app/storage/cas")


def cas_path(address: str) -> str:
    """``<CAS_PATH>/<first 2 hex chars>/<address>``."""
    return os.path.join(cas_root(), address[:2], address)


def is_compressed_on_disk(path: str) -> bool:
    return os.path.exists(path + ZST_SIDECAR)


def mark_compression(path: str, compressed: bool) -> None:
    """Keep the ``.zst`` sidecar in sync with how the block was just written.

    The sidecar tells later uploads that reuse the block whether to decompress.
    A stale sidecar (block rewritten uncompressed after GC) would corrupt reads.
    """
    marker = path + ZST_SIDECAR
    try:
        if compressed:
            open(marker, "wb").close()
        elif os.path.exists(marker):
            os.remove(marker)
    except OSError:
        pass


def stored_block_map(chunk_info: Optional[dict]) -> Dict[str, dict]:
    return {b["hash"]: b for b in (chunk_info or {}).get("stored_blocks") or []}


def resolve_stored_block(block_map: Dict[str, dict], block_hash: str) -> dict:
    """Stored-block entry for ``block_hash``; synthesized from the CAS layout when absent."""
    entry = block_map.get(block_hash)
    if entry is not None:
        return entry
    path = cas_path(block_hash)
    return {
        "hash": block_hash,
        "path": path,
        "was_compressed": is_compressed_on_disk(path),
    }


def is_cas(chunk_info: Optional[dict]) -> bool:
    return bool(chunk_info) and "blocks" in chunk_info and "stored_blocks" in chunk_info
