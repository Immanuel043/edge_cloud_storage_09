import os

import pytest
from app.utils.safe_paths import UnsafePathError, safe_join


def test_joins_inside_base(tmp_path):
    p = safe_join(str(tmp_path), "cache", "ab", "abc_chunk_0.enc")
    assert p == os.path.join(os.path.realpath(tmp_path), "cache", "ab", "abc_chunk_0.enc")


@pytest.mark.parametrize(
    "parts",
    [("..", "etc", "passwd"), ("a/../../x",), ("/etc/passwd",), ("",), (".",)],
)
def test_rejects_escapes(tmp_path, parts):
    with pytest.raises(UnsafePathError):
        safe_join(str(tmp_path), *parts)


def test_rejects_symlink_escape(tmp_path):
    outside = tmp_path / "outside"
    base = tmp_path / "base"
    outside.mkdir()
    base.mkdir()
    (base / "link").symlink_to(outside)
    with pytest.raises(UnsafePathError):
        safe_join(str(base), "link", "x")


def test_transcoder_cached_path_rejects_traversal():
    from app.services.video_transcoder import video_transcoder

    assert video_transcoder.cached_path("../../etc/passwd") is None
    assert video_transcoder.cached_path("3f2c").endswith("3f2c.mp4")
    assert not video_transcoder.is_cached("../../etc/passwd")
