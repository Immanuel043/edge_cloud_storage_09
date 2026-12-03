"""Recommendations must only ever surface the requesting user's own files."""

from datetime import datetime

import pytest
from app.models.database import Recommendation, UserInteraction
from app.services.collaborative_filtering_service import collaborative_filtering_service
from app.services.recommendation_engine import RecommendationEngine

from tests.conftest import make_file, make_user

pytestmark = pytest.mark.ml


def interaction(user, f, weight=5.0, kind="favorite"):
    return UserInteraction(
        user_id=user.id,
        file_id=f.id,
        interaction_type=kind,
        interaction_weight=weight,
        last_interaction_at=datetime.utcnow(),
    )


@pytest.fixture
async def two_users(db_session, mock_user):
    other = make_user(7)
    db_session.add(other)
    await db_session.flush()
    mine = make_file(mock_user, "my-notes.txt")
    theirs = make_file(other, "their-private-diary.txt")
    db_session.add_all([mine, theirs])
    await db_session.flush()
    return mock_user, other, mine, theirs


async def test_trending_excludes_other_users_files(db_session, two_users):
    me, other, mine, theirs = two_users
    # Their file is far more "popular" than mine.
    db_session.add_all([interaction(other, theirs, weight=50.0), interaction(me, mine, weight=1.0)])
    await db_session.flush()

    results = await collaborative_filtering_service.get_trending_files(me.id, db_session, limit=10)

    assert [r["file_id"] for r in results] == [mine.id]
    assert results[0]["file_name"] == "my-notes.txt"


async def test_trending_excludes_trashed_files(db_session, two_users):
    me, _, mine, _ = two_users
    mine.is_deleted = True
    db_session.add(interaction(me, mine))
    await db_session.flush()
    assert await collaborative_filtering_service.get_trending_files(me.id, db_session) == []


async def test_item_based_excludes_other_users_files(db_session, two_users):
    me, other, mine, theirs = two_users
    mine2 = make_file(me, "my-other.txt")
    db_session.add(mine2)
    await db_session.flush()
    # `other` interacted with my file (e.g. via a share) and with their own.
    db_session.add_all(
        [
            interaction(other, mine),
            interaction(other, theirs, weight=100.0),
            interaction(other, mine2, weight=100.0),
        ]
    )
    await db_session.flush()

    results = await collaborative_filtering_service.get_item_based_recommendations(
        mine.id, me.id, db_session, limit=10, min_score=0.0
    )

    assert {r["file_id"] for r in results} == {mine2.id}


async def test_cached_recommendations_resolve_owned_files(db_session, mock_user, mock_files):
    engine = RecommendationEngine()
    for i, f in enumerate(mock_files):
        db_session.add(
            Recommendation(
                user_id=mock_user.id,
                file_id=f.id,
                recommendation_type="similar",
                recommendation_score=0.9 - i * 0.1,
                algorithm="tfidf",
                reason="test",
            )
        )
    await db_session.flush()

    cached = await engine._get_cached_recommendations(mock_user.id, db_session, None, limit=10)

    assert cached is not None
    assert [c["file_name"] for c in cached] == [f.file_name for f in mock_files]


async def test_cached_recommendations_skip_trashed_files(db_session, mock_user, mock_files):
    engine = RecommendationEngine()
    for f in mock_files:
        db_session.add(
            Recommendation(
                user_id=mock_user.id,
                file_id=f.id,
                recommendation_type="similar",
                recommendation_score=0.5,
                algorithm="tfidf",
                reason="test",
            )
        )
    mock_files[0].is_deleted = True
    await db_session.flush()

    cached = await engine._get_cached_recommendations(mock_user.id, db_session, None, limit=10)

    assert mock_files[0].file_name not in [c["file_name"] for c in cached]


def test_diversity_keeps_all_items(monkeypatch):
    engine = RecommendationEngine()
    recs = [
        {"file_id": str(i), "mime_type": "image/jpeg", "recommendation_score": 1 - i / 10}
        for i in range(6)
    ]
    out = engine._promote_diversity(recs)
    assert sorted(r["file_id"] for r in out) == sorted(r["file_id"] for r in recs)
