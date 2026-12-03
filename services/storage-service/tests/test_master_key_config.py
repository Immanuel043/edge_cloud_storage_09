"""ENCRYPTION_MASTER_KEY handling."""

import base64
import importlib.util
import os
from pathlib import Path
from unittest.mock import patch

import pytest

from app.config import Settings
from app.services import encryption

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "export_derived_master_key.py"


def _load_script():
    spec = importlib.util.spec_from_file_location("export_derived_master_key", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_production_requires_master_key():
    env = {"ENVIRONMENT": "production", "ENCRYPTION_MASTER_KEY": ""}
    with patch.dict(os.environ, env):
        with patch.object(Settings, "ENCRYPTION_MASTER_KEY", None):
            with pytest.raises(ValueError, match="ENCRYPTION_MASTER_KEY must be set"):
                Settings()


def test_development_still_allows_derived_key():
    with patch.dict(os.environ, {"ENVIRONMENT": "development"}):
        with patch.object(Settings, "ENCRYPTION_MASTER_KEY", None):
            Settings()  # warns, does not raise


def test_export_script_matches_runtime_derivation():
    mod = _load_script()
    secret = "unit-test-secret-key-value-0123456789"
    with patch.object(encryption.settings, "ENCRYPTION_MASTER_KEY", None), patch.object(
        encryption.settings, "SECRET_KEY", secret
    ):
        assert encryption._get_master_key() == mod.derive(secret)
    assert len(base64.b64decode(base64.b64encode(mod.derive(secret)))) == 32
