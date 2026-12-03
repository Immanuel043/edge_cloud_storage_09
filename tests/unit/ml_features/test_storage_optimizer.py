"""Storage optimizer suggestions from a StorageAnalysis (no DB needed)."""

import uuid
from types import SimpleNamespace

import pytest
from app.models.database import StorageAnalysis
from app.services import storage_optimizer as so
from app.services.storage_optimizer import StorageOptimizerService

GiB = 1024**3

pytestmark = pytest.mark.ml


@pytest.fixture
def optimizer(monkeypatch):
    monkeypatch.setattr(StorageOptimizerService, "MIN_SAVINGS_THRESHOLD", 1)

    async def cold_candidates(user_id, db, limit):
        return [
            {"file": SimpleNamespace(id=uuid.uuid4()), "scoring_method": "age_based"}
            for _ in range(3)
        ]

    async def compressible(user_id, db, limit):
        return [SimpleNamespace(id=uuid.uuid4()) for _ in range(2)]

    monkeypatch.setattr(
        so.storage_analyzer, "get_file_candidates_for_cold_storage", cold_candidates
    )
    monkeypatch.setattr(so.storage_analyzer, "get_compressible_files", compressible)
    return StorageOptimizerService()


def analysis(**kw):
    base = dict(
        id=uuid.uuid4(),
        user_id=uuid.uuid4(),
        total_files=100,
        total_size=10 * GiB,
        duplicate_files=0,
        duplicate_size=0,
        files_never_accessed=0,
        size_never_accessed=0,
        files_older_180d=0,
        size_older_180d=0,
        compressible_files=0,
        compressible_size=0,
        estimated_savings_compression=0,
        files_to_cold=0,
        size_to_cold=0,
        estimated_savings_tiering=0,
    )
    base.update(kw)
    return StorageAnalysis(**base)


@pytest.mark.parametrize(
    "pct,expected",
    [(0.5, "critical"), (0.30, "critical"), (0.2, "high"), (0.1, "medium"), (0.01, "low")],
)
def test_priority_thresholds(optimizer, pct, expected):
    assert optimizer._calculate_priority(pct) == expected


async def test_nothing_to_suggest(optimizer):
    assert await optimizer.generate_suggestions(analysis(), db=None) == []


async def test_tier_migration_suggestion(optimizer):
    a = analysis(files_to_cold=3, size_to_cold=4 * GiB, estimated_savings_tiering=2 * GiB)
    [s] = await optimizer.generate_suggestions(a, db=None)
    assert s.suggestion_type == "tier_migration"
    assert s.priority == "high"  # 20% of total
    assert s.estimated_savings == 2 * GiB
    assert len(s.action_details["file_ids"]) == 3
    assert s.is_auto_applicable


async def test_duplicates_require_confirmation(optimizer):
    a = analysis(duplicate_files=4, duplicate_size=4 * GiB)
    [s] = await optimizer.generate_suggestions(a, db=None)
    assert s.suggestion_type == "deduplication"
    assert s.priority == "critical"
    assert not s.is_auto_applicable


async def test_all_kinds_together(optimizer):
    a = analysis(
        files_to_cold=3,
        size_to_cold=GiB,
        estimated_savings_tiering=GiB,
        compressible_files=2,
        compressible_size=GiB,
        estimated_savings_compression=GiB // 2,
        duplicate_files=1,
        duplicate_size=GiB,
        files_never_accessed=5,
        size_never_accessed=GiB,
        files_older_180d=10,
        size_older_180d=3 * GiB,
    )
    kinds = [s.suggestion_type for s in await optimizer.generate_suggestions(a, db=None)]
    assert kinds == ["tier_migration", "compression", "deduplication", "cleanup", "cleanup"]


async def test_below_threshold_is_skipped(optimizer, monkeypatch):
    monkeypatch.setattr(StorageOptimizerService, "MIN_SAVINGS_THRESHOLD", 10 * GiB)
    a = analysis(duplicate_files=4, duplicate_size=GiB)
    assert await optimizer.generate_suggestions(a, db=None) == []
