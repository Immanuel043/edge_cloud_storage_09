"""Quota analytics endpoints (/api/v1/quota/*) against the real schema."""

import pytest

pytestmark = pytest.mark.api

BASE = "/api/v1/quota"


@pytest.fixture
def plan_allows_ai(async_client, mock_user):
    """Bypass the billing plan gate on /prediction (BillingService needs seeded plans)."""
    from app.main import app
    from app.routers.quota_analytics import router

    route = next(r for r in router.routes if getattr(r, "path", "").endswith("/prediction"))
    gates = [
        d.call
        for d in route.dependant.dependencies
        if getattr(d.call, "__name__", "").startswith("require_plan_feature__")
    ]
    assert gates, "plan gate not found on /prediction"

    async def _allow():
        return mock_user

    for g in gates:
        app.dependency_overrides[g] = _allow
    return async_client


async def test_history(async_client, mock_usage_history):
    r = await async_client.get(f"{BASE}/history?days=30")
    assert r.status_code == 200
    data = r.json()
    assert data["total_points"] == len(data["data_points"]) >= 29
    assert data["data_points"][-1]["storage_used"] == mock_usage_history[-1].storage_used


async def test_history_validates_days(async_client):
    assert (await async_client.get(f"{BASE}/history?days=3")).status_code == 422


async def test_alerts_list_and_dismiss(async_client, mock_quota_alert):
    """Regression: listing alerts 500'd on the nonexistent alert.usage_percent."""
    r = await async_client.get(f"{BASE}/alerts")
    assert r.status_code == 200, r.text
    [alert] = r.json()
    assert alert["alert_type"] == "70_percent"
    assert alert["usage_percent"] == pytest.approx(70.0)
    assert "70% full" in alert["message"]

    r = await async_client.post(f"{BASE}/alerts/dismiss", json={"alert_id": alert["id"]})
    assert r.status_code == 200, r.text
    assert (await async_client.get(f"{BASE}/alerts")).json() == []
    assert len((await async_client.get(f"{BASE}/alerts?include_dismissed=true")).json()) == 1


async def test_stats(async_client, mock_usage_history, mock_quota_prediction, mock_quota_alert):
    r = await async_client.get(f"{BASE}/stats")
    assert r.status_code == 200, r.text
    data = r.json()
    assert data["current_usage"]["percent"] == pytest.approx(0.5)
    assert data["trends"]["growth_rate_30d"] > 0
    assert data["predictions"]["available"] is True
    assert data["alerts"]["active_count"] == 1


async def test_prediction_generated_then_cached(plan_allows_ai, mock_usage_history):
    client = plan_allows_ai
    r = await client.get(f"{BASE}/prediction")
    assert r.status_code == 200, r.text
    first = r.json()
    assert first["predicted_30d"] > first["current_usage_bytes"]
    assert first["model_type"] in ("prophet", "linear_regression", "moving_average")

    cached = (await client.get(f"{BASE}/prediction")).json()
    assert cached["predicted_30d"] == first["predicted_30d"]


async def test_prediction_needs_history(plan_allows_ai):
    r = await plan_allows_ai.get(f"{BASE}/prediction")
    assert r.status_code == 400
