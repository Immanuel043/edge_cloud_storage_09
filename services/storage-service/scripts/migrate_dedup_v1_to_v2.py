"""Re-encrypt legacy (v1) convergent dedup blocks under the v2 key schedule.

For every content-addressed file (and file version) whose ``chunk_info`` is
still convergent key v1:
  1. decrypt each block with its v1 key (owner first, then other users whose
     files map the block — v1 blocks were keyed by whoever wrote them first),
     verify the plaintext SHA-256, re-seal it under the v2 key at its keyed
     per-user address (atomic write; existing v2 files are reused);
  2. in one transaction (object row locked): point ``file_block_mappings`` at
     ``content_blocks`` rows for the new addresses and store the new
     ``chunk_info``.
Old v1 CAS files are not deleted here; the dedup GC removes them once no
mapping references them. Safe to re-run: migrated rows are skipped.

Usage:
    docker compose exec -T storage-service python -m scripts.migrate_dedup_v1_to_v2 --dry-run
    docker compose exec -T storage-service python -m scripts.migrate_dedup_v1_to_v2
"""

from __future__ import annotations

import argparse
import asyncio
import logging
from collections import defaultdict
from typing import Dict, List

from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError

from app.database import async_session
from app.models.database import ContentBlock, FileBlockMapping, FileVersion, Object
from app.services import convergent_crypto as cc
from app.services.dedup_migration import (
    BlockMigrationError,
    ChunkInfoMigration,
    migrate_chunk_info,
    needs_migration,
)

logger = logging.getLogger("migrate_dedup_v1_to_v2")


async def _ids_needing_migration(query, limit: int | None) -> list:
    """Stream (id, chunk_info) rows; keep only ids of v1 convergent CAS rows."""
    ids = []
    async with async_session() as db:
        result = await db.stream(query.execution_options(yield_per=500))
        async for rid, chunk_info in result:
            if needs_migration(chunk_info):
                ids.append(rid)
                if limit and len(ids) >= limit:
                    break
    return ids


async def _key_users_by_hash(db, hashes: List[str]) -> Dict[str, List[str]]:
    """Users whose files map each v1 block (candidate v1 key owners)."""
    out: Dict[str, List[str]] = defaultdict(list)
    for i in range(0, len(hashes), 1000):
        rows = await db.execute(
            select(ContentBlock.block_hash, Object.user_id)
            .join(FileBlockMapping, FileBlockMapping.block_id == ContentBlock.id)
            .join(Object, Object.id == FileBlockMapping.file_id)
            .where(ContentBlock.block_hash.in_(hashes[i : i + 1000]))
            .group_by(ContentBlock.block_hash, Object.user_id)
            # earliest file first: most likely the user who wrote the block
            .order_by(func.min(Object.created_at))
        )
        for h, uid in rows:
            if str(uid) not in out[h]:
                out[h].append(str(uid))
    return out


async def _ensure_content_block(db, address: str, size: int):
    row = await db.execute(select(ContentBlock.id).where(ContentBlock.block_hash == address))
    block_id = row.scalar_one_or_none()
    if block_id is not None:
        return block_id
    try:
        async with db.begin_nested():
            cb = ContentBlock(block_hash=address, block_size=size)
            db.add(cb)
            await db.flush()
            return cb.id
    except IntegrityError:  # inserted concurrently
        row = await db.execute(select(ContentBlock.id).where(ContentBlock.block_hash == address))
        return row.scalar_one()


async def remap_block_mappings(db, file_id, mig: ChunkInfoMigration) -> None:
    for mb in mig.blocks.values():
        new_id = await _ensure_content_block(db, mb.address, mb.size)
        old_ids = select(ContentBlock.id).where(ContentBlock.block_hash == mb.old_hash)
        await db.execute(
            update(FileBlockMapping)
            .where(FileBlockMapping.file_id == file_id, FileBlockMapping.block_id.in_(old_ids))
            .values(block_id=new_id)
            .execution_options(synchronize_session=False)
        )


_cas_users: List[str] | None = None


async def _v2_copy_owners(db, content_hash: str) -> List[str]:
    """Users who already hold a migrated (v2) copy of a v1 block.

    Once the first writer's files are migrated, their mappings no longer point
    at the v1 block, so the mapping query cannot name its key owner any more.
    """
    global _cas_users
    if _cas_users is None:
        rows = await db.execute(
            select(Object.user_id).where(Object.storage_type == "content_addressed").distinct()
        )
        _cas_users = [str(u) for u in rows.scalars() if u is not None]
    by_addr = {cc.block_address(u, content_hash): u for u in _cas_users}
    found = await db.execute(
        select(ContentBlock.block_hash).where(ContentBlock.block_hash.in_(list(by_addr)))
    )
    return [by_addr[a] for a in found.scalars()]


async def _migrate(db, row, user_id, dry_run: bool, remap: bool) -> ChunkInfoMigration:
    hashes = sorted({b["hash"] for b in row.chunk_info["blocks"]})
    key_users = await _key_users_by_hash(db, hashes)
    tried_copies = set()
    while True:
        try:
            mig = await asyncio.to_thread(
                migrate_chunk_info,
                user_id,
                row.chunk_info,
                lambda h: key_users.get(h, []),
                dry_run,
            )
            break
        except BlockMigrationError as exc:
            h = exc.content_hash
            if not exc.key_not_found or h in tried_copies:
                raise
            tried_copies.add(h)
            extra = [u for u in await _v2_copy_owners(db, h) if u not in key_users.get(h, [])]
            if not extra:
                raise
            key_users.setdefault(h, []).extend(extra)
    if not dry_run:
        if remap:
            await remap_block_mappings(db, row.id, mig)
        row.chunk_info = mig.chunk_info  # new dict -> JSON column is marked dirty
    return mig


async def migrate_objects(dry_run: bool, limit: int | None) -> Dict[str, int]:
    stats = defaultdict(int)
    todo = await _ids_needing_migration(
        select(Object.id, Object.chunk_info).where(Object.storage_type == "content_addressed"),
        limit,
    )
    logger.info("objects needing migration: %d", len(todo))

    for oid in todo:
        async with async_session() as db:
            async with db.begin():
                obj = (
                    await db.execute(select(Object).where(Object.id == oid).with_for_update())
                ).scalar_one_or_none()
                if obj is None or not needs_migration(obj.chunk_info):
                    stats["skipped"] += 1
                    continue
                try:
                    mig = await _migrate(db, obj, obj.user_id, dry_run, remap=True)
                except (BlockMigrationError, OSError) as exc:
                    logger.error("object %s: %s", oid, exc)
                    stats["failed"] += 1
                    continue
                stats["objects"] += 1
                stats["blocks_written"] += mig.written
    return stats


async def migrate_versions(dry_run: bool, limit: int | None) -> Dict[str, int]:
    stats = defaultdict(int)
    todo = await _ids_needing_migration(select(FileVersion.id, FileVersion.chunk_info), limit)
    logger.info("file versions needing migration: %d", len(todo))

    for vid in todo:
        async with async_session() as db:
            async with db.begin():
                res = await db.execute(
                    select(FileVersion, Object.user_id)
                    .join(Object, Object.id == FileVersion.file_id)
                    .where(FileVersion.id == vid)
                    .with_for_update(of=FileVersion)
                )
                found = res.first()
                if found is None or not needs_migration(found[0].chunk_info):
                    stats["skipped"] += 1
                    continue
                version, user_id = found
                try:
                    mig = await _migrate(db, version, user_id, dry_run, remap=False)
                except (BlockMigrationError, OSError) as exc:
                    logger.error("file version %s: %s", vid, exc)
                    stats["failed"] += 1
                    continue
                stats["versions"] += 1
                stats["blocks_written"] += mig.written
    return stats


async def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--dry-run", action="store_true", help="verify only; write nothing")
    parser.add_argument("--limit", type=int, default=None, help="max rows per table")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")

    objects = await migrate_objects(args.dry_run, args.limit)
    versions = await migrate_versions(args.dry_run, args.limit)
    logger.info("objects: %s", dict(objects))
    logger.info("versions: %s", dict(versions))
    if args.dry_run:
        logger.info("dry run: nothing was written")
    return 1 if objects["failed"] or versions["failed"] else 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
