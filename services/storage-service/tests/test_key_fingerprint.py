import json
import os
import tempfile

import pytest

from app.services import key_fingerprint as kf


def test_pin_then_verify_then_detect_change():
    with tempfile.TemporaryDirectory() as root:
        cur = {"master_key": kf.fingerprint(b"a" * 32), "dedup_secret": kf.fingerprint(b"b" * 32)}
        assert kf.verify_or_pin(root, cur) == "pinned"
        assert kf.verify_or_pin(root, cur) == "verified"
        with pytest.raises(kf.KeyMismatchError, match="master_key"):
            kf.verify_or_pin(root, {**cur, "master_key": kf.fingerprint(b"c" * 32)})


def test_fingerprint_does_not_reveal_key():
    key = os.urandom(32)
    assert key.hex()[:32] not in kf.fingerprint(key)
    assert kf.fingerprint(key) == kf.fingerprint(key)


def test_new_key_name_is_added_not_rejected():
    with tempfile.TemporaryDirectory() as root:
        kf.verify_or_pin(root, {"master_key": "x"})
        assert kf.verify_or_pin(root, {"master_key": "x", "dedup_secret": "y"}) == "updated"
        with open(os.path.join(root, kf.FILENAME)) as f:
            assert json.load(f) == {"master_key": "x", "dedup_secret": "y"}


def test_check_keys_uses_live_keys_and_can_be_disabled(monkeypatch):
    with tempfile.TemporaryDirectory() as root:
        kf.check_keys(root)
        with open(os.path.join(root, kf.FILENAME)) as f:
            assert json.load(f) == kf.current_fingerprints()
        with open(os.path.join(root, kf.FILENAME), "w") as f:
            json.dump({"master_key": "0" * 32}, f)
        with pytest.raises(kf.KeyMismatchError):
            kf.check_keys(root)
        monkeypatch.setenv("KEY_FINGERPRINT_CHECK", "off")
        kf.check_keys(root)
