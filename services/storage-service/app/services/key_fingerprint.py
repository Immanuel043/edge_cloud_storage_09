"""Refuse to start when an encryption key changed under existing data.

ENCRYPTION_MASTER_KEY wraps every server-side file key and the dedup secret
keys every convergent block. Changing either (or SECRET_KEY while the master
key is still derived from it) makes stored files unreadable, and the service
would otherwise only fail later, per file, with decryption errors.

On first start a non-reversible fingerprint (HMAC of a fixed label under the
key) is written to ``<STORAGE_ROOT>/.key_fingerprints.json``. Later starts
compare against it. ``KEY_FINGERPRINT_CHECK=off`` disables the check (only for
deliberate disaster recovery).
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import os
from typing import Dict

logger = logging.getLogger(__name__)

FILENAME = ".key_fingerprints.json"
_LABEL = b"ecs-key-fingerprint-v1"


class KeyMismatchError(RuntimeError):
    pass


def fingerprint(key: bytes) -> str:
    return hmac.new(key, _LABEL, hashlib.sha256).hexdigest()[:32]


def current_fingerprints() -> Dict[str, str]:
    from . import convergent_crypto
    from .encryption import MASTER_KEY

    return {
        "master_key": fingerprint(MASTER_KEY),
        "dedup_secret": fingerprint(convergent_crypto._dedup_secret()),
    }


def verify_or_pin(storage_root: str, current: Dict[str, str]) -> str:
    """Pin fingerprints on first run; raise KeyMismatchError if any changed.

    Returns "pinned", "verified" or "updated" (a new key name was added).
    """
    path = os.path.join(storage_root, FILENAME)
    os.makedirs(storage_root, exist_ok=True)
    try:
        # O_EXCL: several services share the storage root and start together.
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        pass
    else:
        with os.fdopen(fd, "w") as f:
            json.dump(current, f, indent=2, sort_keys=True)
        return "pinned"

    with open(path) as f:
        pinned = json.load(f)
    changed = [k for k, v in current.items() if k in pinned and pinned[k] != v]
    if changed:
        raise KeyMismatchError(
            f"Encryption key(s) changed since data was written: {', '.join(changed)}. "
            "Restore the previous ENCRYPTION_MASTER_KEY / DEDUP_CONVERGENT_SECRET "
            "(or SECRET_KEY if the master key was derived from it). "
            f"Pinned fingerprints: {path}. Set KEY_FINGERPRINT_CHECK=off only for "
            "deliberate recovery."
        )
    missing = {k: v for k, v in current.items() if k not in pinned}
    if missing:
        pinned.update(missing)
        tmp = path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(pinned, f, indent=2, sort_keys=True)
        os.replace(tmp, path)
        return "updated"
    return "verified"


def check_keys(storage_root: str) -> None:
    if os.getenv("KEY_FINGERPRINT_CHECK", "on").lower() in ("off", "0", "false", "no"):
        logger.warning("KEY_FINGERPRINT_CHECK is off: encryption key changes are not detected")
        return
    status = verify_or_pin(storage_root, current_fingerprints())
    logger.info("Encryption key fingerprints %s", status)
