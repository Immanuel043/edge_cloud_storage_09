"""Route rate limiter (app/utils/rate_limiter_v2.RateLimiter) against fakeredis."""

import os
import sys

import pytest

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://x:x@localhost:5432/test")
os.environ.setdefault("SECRET_KEY", "test_secret_key_for_testing_only_32b")

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

fakeredis = pytest.importorskip("fakeredis")

from app.utils import rate_limiter_v2 as rl  # noqa: E402
from fastapi import APIRouter, Depends, FastAPI  # noqa: E402
from httpx import ASGITransport, AsyncClient  # noqa: E402


async def _caller(request):
    return f"ip:{request.headers.get('x-test-ip', '1.1.1.1')}"


def _limit(times):
    return Depends(rl.RateLimiter(times=times, minutes=1, identifier=_caller))


def _build_app():
    files = APIRouter(prefix="/files")
    other = APIRouter(prefix="/other")

    @files.get("/stats", dependencies=[_limit(2)])
    async def file_stats():
        return {}

    @files.get("/{file_id}", dependencies=[_limit(2)])
    async def get_file(file_id: str):
        return {"id": file_id}

    # Same relative path as files' route, under another prefix.
    @other.get("/{file_id}", dependencies=[_limit(2)])
    async def get_other(file_id: str):
        return {"id": file_id}

    api = APIRouter(prefix="/api/v1")
    api.include_router(files)
    api.include_router(other)
    app = FastAPI()
    app.include_router(api)
    return app


@pytest.fixture
async def client():
    redis = fakeredis.FakeAsyncRedis(decode_responses=True)
    rl.init_rate_limiter(redis)
    async with AsyncClient(transport=ASGITransport(app=_build_app()), base_url="http://t") as c:
        yield c, redis
    rl.close_rate_limiter()
    await redis.aclose()


async def test_limits_then_429_with_retry_after(client):
    c, _ = client
    assert (await c.get("/api/v1/files/a")).status_code == 200
    assert (await c.get("/api/v1/files/a")).status_code == 200
    r = await c.get("/api/v1/files/a")
    assert r.status_code == 429
    assert r.json()["detail"]["error"] == "rate_limit_exceeded"
    assert 0 < int(r.json()["detail"]["retry_after"]) <= 60


async def test_bucket_is_route_template_not_url(client):
    c, redis = client
    # Different file ids hit the same route, so they share one bucket.
    assert (await c.get("/api/v1/files/a")).status_code == 200
    assert (await c.get("/api/v1/files/b")).status_code == 200
    assert (await c.get("/api/v1/files/c")).status_code == 429
    keys = await redis.keys("ratelimit:*")
    assert keys == [
        f"ratelimit:ip:1.1.1.1:GET:{__name__}._build_app.<locals>.get_file"
        ":/files/{file_id}:2/60000"
    ]


async def test_routes_and_callers_have_separate_buckets(client):
    c, _ = client
    for _ in range(2):
        assert (await c.get("/api/v1/files/a")).status_code == 200
    assert (await c.get("/api/v1/files/a")).status_code == 429
    # Other routes (including one with the same relative path) are unaffected.
    assert (await c.get("/api/v1/files/stats")).status_code == 200
    assert (await c.get("/api/v1/other/a")).status_code == 200
    # Another caller on the exhausted route is unaffected.
    r = await c.get("/api/v1/files/a", headers={"x-test-ip": "2.2.2.2"})
    assert r.status_code == 200


async def test_window_expiry_resets(client):
    c, redis = client
    for _ in range(2):
        await c.get("/api/v1/files/a")
    assert (await c.get("/api/v1/files/a")).status_code == 429
    for key in await redis.keys("ratelimit:*"):
        await redis.delete(key)
    assert (await c.get("/api/v1/files/a")).status_code == 200


async def test_uninitialised_limiter_refuses():
    rl.close_rate_limiter()
    app = _build_app()
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as c:
        with pytest.raises(RuntimeError, match="not initialised"):
            await c.get("/api/v1/files/a")


def test_rejects_bad_config():
    with pytest.raises(ValueError):
        rl.RateLimiter(times=0, minutes=1)
    with pytest.raises(ValueError):
        rl.RateLimiter(times=5)
