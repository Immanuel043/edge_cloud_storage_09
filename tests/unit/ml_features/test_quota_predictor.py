"""Quota prediction: algorithms on synthetic series + the DB-backed entry points."""

from datetime import datetime, timedelta

import numpy as np
import pandas as pd
import pytest
from app.models.database import StorageUsageHistory
from app.services.quota_predictor import QuotaPredictorService

GiB = 1024**3
MiB = 1024**2

pytestmark = pytest.mark.ml


def series(values):
    start = datetime(2026, 1, 1)
    return pd.DataFrame(
        {"date": [start + timedelta(days=i) for i in range(len(values))], "storage_used": values}
    )


@pytest.fixture
def predictor():
    return QuotaPredictorService()


class TestLinearRegression:
    def test_perfect_linear_growth(self, predictor):
        values = [GiB + i * 100 * MiB for i in range(20)]
        r = predictor._predict_linear_regression(series(values), quota=10 * GiB)

        last = values[-1]
        assert r["model_type"] == "linear_regression"
        assert r["predicted_7d"] == pytest.approx(last + 7 * 100 * MiB, rel=1e-6)
        assert r["predicted_30d"] == pytest.approx(last + 30 * 100 * MiB, rel=1e-6)
        assert r["confidence_7d"] == pytest.approx(0.95)
        assert r["confidence_7d"] > r["confidence_14d"] > r["confidence_30d"]
        assert r["days_until_full"] == int((10 * GiB - last) / (100 * MiB))

    def test_shrinking_usage_never_fills(self, predictor):
        values = [5 * GiB - i * MiB for i in range(10)]
        r = predictor._predict_linear_regression(series(values), quota=10 * GiB)
        assert r["days_until_full"] is None


class TestMovingAverage:
    def test_steady_growth_is_confident(self, predictor):
        """Regression: confidence used to be pinned at the 0.3 floor for any
        realistic byte count (variance in bytes^2 divided by bytes)."""
        values = [5 * GiB + i * 100 * MiB for i in range(10)]
        r = predictor._predict_moving_average(series(values), quota=10 * GiB)
        assert r["confidence_7d"] == pytest.approx(0.8 * 0.9)
        assert r["predicted_7d"] == values[-1] + 7 * 100 * MiB

    def test_noisy_growth_is_less_confident(self, predictor):
        rng = np.random.default_rng(0)
        steady = [5 * GiB + i * 100 * MiB for i in range(10)]
        noisy = [v + int(rng.integers(-300, 300)) * MiB for v in steady]
        a = predictor._predict_moving_average(series(steady), quota=10 * GiB)
        b = predictor._predict_moving_average(series(noisy), quota=10 * GiB)
        assert b["confidence_7d"] < a["confidence_7d"]
        assert 0.3 * 0.9 <= b["confidence_7d"] <= 0.8 * 0.9

    def test_flat_usage(self, predictor):
        r = predictor._predict_moving_average(series([3 * GiB] * 8), quota=10 * GiB)
        assert r["days_until_full"] is None
        assert r["predicted_30d"] == 3 * GiB

    def test_single_point(self, predictor):
        r = predictor._predict_moving_average(series([GiB]), quota=10 * GiB)
        assert r["confidence_7d"] == pytest.approx(0.5 * 0.9)


def test_days_until_full_from_forecast(predictor):
    forecast = pd.DataFrame(
        {
            "ds": [datetime(2026, 1, 1) + timedelta(days=i) for i in range(10)],
            "yhat": [i * GiB for i in range(10)],
        }
    )
    assert predictor._calculate_days_until_full(forecast, quota=5 * GiB) == 5
    assert predictor._calculate_days_until_full(forecast, quota=100 * GiB) is None


async def test_unknown_model_type_returns_none(predictor):
    assert await predictor._predict_with_model(series([1, 2, 3]), 10, "nope") is None


# --------------------------------------------------------------------------- DB


async def test_predict_user_quota_from_history(
    predictor, db_session, mock_user, mock_usage_history
):
    r = await predictor.predict_user_quota(
        str(mock_user.id), db_session, force_model="linear_regression"
    )
    assert r["model_type"] == "linear_regression"
    assert r["user_id"] == str(mock_user.id)
    assert r["quota_bytes"] == mock_user.storage_quota
    assert r["current_usage_bytes"] == mock_usage_history[-1].storage_used
    assert r["predicted_7d"] > r["current_usage_bytes"]


async def test_insufficient_history_returns_none(predictor, db_session, mock_user):
    for i in range(predictor.MIN_DATA_POINTS - 1):
        db_session.add(
            StorageUsageHistory(
                user_id=mock_user.id, date=datetime.utcnow() - timedelta(days=i), storage_used=GiB
            )
        )
    await db_session.flush()
    assert await predictor.predict_user_quota(str(mock_user.id), db_session) is None


async def test_unknown_user_returns_none(predictor, db_session, db_engine):
    import uuid

    assert await predictor.predict_user_quota(str(uuid.uuid4()), db_session) is None


async def test_batch_predicts_only_users_with_history(
    predictor, db_session, mock_user, mock_usage_history, mock_users
):
    results = await predictor.batch_predict_all_users(db_session)
    ids = {r["user_id"] for r in results}
    assert str(mock_user.id) in ids
    assert not ids & {str(u.id) for u in mock_users}
