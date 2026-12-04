"""
Shared fixtures for the repo-root test suite (tests/).

Database fixtures run against the real schema on PostgreSQL (the models use
UUID/JSONB columns that SQLite cannot create). The database comes from
TEST_DATABASE_URL, else DATABASE_URL; tests that need it are skipped when it
is unreachable. Each test runs inside a transaction that is rolled back, so
commits made by route handlers or services never persist between tests.
"""

import asyncio
import os
import sys
import uuid
from datetime import datetime, timedelta
from typing import AsyncGenerator
from unittest.mock import MagicMock, Mock

import pytest

os.environ.setdefault("SECRET_KEY", "test-secret-key-for-unit-tests-only-32b")
os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@localhost:5432/test")
os.environ.setdefault("TESTING", "true")
# Tests must never pin key fingerprints into a real storage root.
os.environ.setdefault("KEY_FINGERPRINT_CHECK", "off")

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "../services/storage-service"))

from app.models.database import (  # noqa: E402
    Base,
    Object,
    OrganizationRule,
    QuotaAlert,
    QuotaPrediction,
    StorageUsageHistory,
    User,
)
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine  # noqa: E402

TEST_DATABASE_URL = os.getenv("TEST_DATABASE_URL") or os.environ["DATABASE_URL"]


@pytest.fixture(scope="session")
def event_loop():
    """One loop for the session so the shared engine's connections stay valid."""
    loop = asyncio.new_event_loop()
    yield loop
    loop.close()


# =============================================================================
# Database
# =============================================================================


@pytest.fixture(scope="session")
async def db_engine():
    engine = create_async_engine(TEST_DATABASE_URL, pool_pre_ping=True)
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
    except Exception as e:  # unreachable DB, bad credentials, not Postgres...
        await engine.dispose()
        pytest.skip(f"PostgreSQL test database unavailable ({type(e).__name__}: {e})")
    yield engine
    await engine.dispose()


@pytest.fixture
async def db_session(db_engine) -> AsyncGenerator[AsyncSession, None]:
    """Session bound to an outer transaction that is rolled back after the test.

    ``create_savepoint`` turns the session's own commit()/rollback() into
    savepoint operations, so code under test can commit freely.
    """
    async with db_engine.connect() as conn:
        outer = await conn.begin()
        session = AsyncSession(
            bind=conn, expire_on_commit=False, join_transaction_mode="create_savepoint"
        )
        try:
            yield session
        finally:
            await session.close()
            await outer.rollback()


# =============================================================================
# Users and files
# =============================================================================


def make_user(i: int = 0, **kw) -> User:
    tag = uuid.uuid4().hex[:10]
    defaults = dict(
        id=uuid.uuid4(),
        username=f"user{i}_{tag}",
        email=f"user{i}_{tag}@example.com",
        password_hash="x",
        storage_quota=10 * 1024**3,
        storage_used=5 * 1024**3,
        is_active=True,
        email_verified=True,
        created_at=datetime.utcnow(),
    )
    defaults.update(kw)
    return User(**defaults)


@pytest.fixture
async def mock_user(db_session) -> User:
    user = make_user()
    db_session.add(user)
    await db_session.flush()
    return user


@pytest.fixture
async def test_user(mock_user) -> User:
    """Alias used by the API tests."""
    return mock_user


@pytest.fixture
async def mock_users(db_session) -> list:
    users = [
        make_user(
            i, storage_used=i * 1024**3, created_at=datetime.utcnow() - timedelta(days=30 * i)
        )
        for i in range(1, 6)
    ]
    db_session.add_all(users)
    await db_session.flush()
    return users


def make_file(user, name: str, **kw) -> Object:
    defaults = dict(
        id=uuid.uuid4(),
        user_id=user.id,
        file_name=name,
        file_size=1024 * 1024,
        mime_type="application/octet-stream",
        storage_tier="cache",
        storage_type="chunked",
        created_at=datetime.utcnow(),
        last_accessed=datetime.utcnow(),
    )
    defaults.update(kw)
    return Object(**defaults)


@pytest.fixture
async def mock_file(db_session, mock_user) -> Object:
    f = make_file(mock_user, "test_file.pdf", mime_type="application/pdf")
    db_session.add(f)
    await db_session.flush()
    return f


@pytest.fixture
async def mock_files(db_session, mock_user) -> list:
    specs = [
        ("report.pdf", "application/pdf", "cache"),
        ("photo.jpg", "image/jpeg", "cache"),
        ("clip.mp4", "video/mp4", "warm"),
        ("archive.zip", "application/zip", "cold"),
        ("notes.txt", "text/plain", "cache"),
    ]
    files = [
        make_file(
            mock_user,
            name,
            mime_type=mime,
            storage_tier=tier,
            file_size=1024 * 1024 * i,
            created_at=datetime.utcnow() - timedelta(days=i),
        )
        for i, (name, mime, tier) in enumerate(specs, start=1)
    ]
    db_session.add_all(files)
    await db_session.flush()
    return files


# =============================================================================
# ML feature data
# =============================================================================


@pytest.fixture
async def mock_usage_history(db_session, mock_user) -> list:
    """30 days of steadily growing usage (100 MiB/day)."""
    today = datetime.utcnow().replace(hour=0, minute=0, second=0, microsecond=0)
    history = [
        StorageUsageHistory(
            user_id=mock_user.id,
            date=today - timedelta(days=29 - i),
            storage_used=5 * 1024**3 + i * 100 * 1024**2,
            file_count=100 + i,
        )
        for i in range(30)
    ]
    db_session.add_all(history)
    await db_session.flush()
    return history


@pytest.fixture
async def mock_quota_prediction(db_session, mock_user) -> QuotaPrediction:
    prediction = QuotaPrediction(
        user_id=mock_user.id,
        model_type="linear_regression",
        predicted_7d=6 * 1024**3,
        predicted_14d=7 * 1024**3,
        predicted_30d=9 * 1024**3,
        confidence_7d=0.9,
        confidence_14d=0.8,
        confidence_30d=0.7,
        days_until_full=40,
    )
    db_session.add(prediction)
    await db_session.flush()
    return prediction


@pytest.fixture
async def mock_quota_alert(db_session, mock_user) -> QuotaAlert:
    alert = QuotaAlert(
        user_id=mock_user.id,
        alert_type="70_percent",
        current_usage_bytes=7 * 1024**3,
        quota_bytes=mock_user.storage_quota,
        threshold_percent=0.70,
    )
    db_session.add(alert)
    await db_session.flush()
    return alert


@pytest.fixture
async def mock_rule(db_session, mock_user) -> OrganizationRule:
    rule = OrganizationRule(
        user_id=mock_user.id,
        rule_name="PDFs",
        rule_type="extension",
        file_extensions=[".pdf"],
        target_folder_path="/Documents/PDF",
        priority=10,
        is_active=True,
    )
    db_session.add(rule)
    await db_session.flush()
    return rule


# =============================================================================
# HTTP client
# =============================================================================


@pytest.fixture
async def async_client(db_session, mock_user, monkeypatch):
    """ASGI client with the DB bound to the test transaction and auth as mock_user.

    Rate limiting needs Redis (init_rate_limiter at startup); it is disabled.
    """
    from app import database, dependencies
    from app.main import app
    from app.utils.rate_limiter_v2 import RateLimiter
    from fastapi import Request, Response
    from httpx import ASGITransport, AsyncClient

    async def _no_limit(self, request: Request, response: Response):
        return None

    monkeypatch.setattr(RateLimiter, "__call__", _no_limit)

    async def _db():
        yield db_session

    async def _user():
        return mock_user

    app.dependency_overrides[database.get_db] = _db
    app.dependency_overrides[dependencies.get_db] = _db
    app.dependency_overrides[dependencies.get_current_user] = _user
    mock_user.token = "test-token"  # never checked: auth is overridden
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as c:
            yield c
    finally:
        app.dependency_overrides.clear()


# =============================================================================
# Plain mocks
# =============================================================================


@pytest.fixture
def mock_redis():
    redis_mock = MagicMock()
    redis_mock.get.return_value = None
    redis_mock.set.return_value = True
    redis_mock.delete.return_value = True
    redis_mock.exists.return_value = False
    return redis_mock


@pytest.fixture
def mock_kafka_producer():
    producer_mock = MagicMock()
    producer_mock.send.return_value = Mock()
    return producer_mock
