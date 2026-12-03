#!/usr/bin/env python3
"""Print the storage master key that is currently derived from SECRET_KEY.

Deployments that never set ENCRYPTION_MASTER_KEY wrap every file key with a key
derived from SECRET_KEY (see app/services/encryption.py::_get_master_key). To
decouple storage encryption from the JWT secret WITHOUT re-encrypting anything:

    SECRET_KEY=<current value> python scripts/export_derived_master_key.py

then set ENCRYPTION_MASTER_KEY to the printed value (and keep it backed up).
After that SECRET_KEY can be rotated safely.

The output is a secret: do not log it or paste it anywhere public.
"""

import base64
import os
import sys

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

# Must stay identical to app/services/encryption.py::_get_master_key
HKDF_SALT = b"edge-cloud-storage-master-key-v1"
HKDF_INFO = b"encryption-master-key"


def derive(secret_key: str) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=HKDF_SALT, info=HKDF_INFO).derive(
        secret_key.encode()
    )


def main() -> int:
    secret = os.environ.get("SECRET_KEY")
    if not secret:
        print("SECRET_KEY is not set in the environment", file=sys.stderr)
        return 1
    if os.environ.get("ENCRYPTION_MASTER_KEY"):
        print(
            "ENCRYPTION_MASTER_KEY is already set; the derived key is not in use.",
            file=sys.stderr,
        )
        return 1
    print(base64.b64encode(derive(secret)).decode())
    return 0


if __name__ == "__main__":
    sys.exit(main())
