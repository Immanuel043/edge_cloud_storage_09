"""Build filesystem paths from untrusted components without escaping a base dir.

IDs that reach path construction (upload ids, file ids, size names) come from
URLs. They are normally UUIDs that were already looked up in the database, but
the path code should not rely on that: ``safe_join`` refuses anything that
would resolve outside ``base`` (``..``, absolute paths, symlink tricks).
"""

import os


class UnsafePathError(ValueError):
    """A path component would escape its base directory."""


def safe_join(base: str, *parts: str) -> str:
    """Join ``parts`` onto ``base`` and return the result, or raise.

    The returned path is normalised and guaranteed to be strictly inside
    ``base`` (after resolving symlinks in ``base`` itself).
    """
    root = os.path.realpath(base)
    path = os.path.realpath(os.path.join(root, *[str(p) for p in parts]))
    if not path.startswith(root + os.sep):
        raise UnsafePathError(f"path escapes {base!r}")
    return path
