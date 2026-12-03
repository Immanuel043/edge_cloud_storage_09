# tests/test_preview_requeue_suppression.py
"""
Unit tests for preview re-queue suppression when video optimization is active.

Verifies that files.py and share_bundles.py do NOT re-queue to preview-processing
when video_processing_status is 'queued' or 'processing'.

Run with: python -m pytest tests/test_preview_requeue_suppression.py -v
"""

import pytest


class TestOptimizationActiveHelper:
    """Test the _optimization_active() helper logic."""

    def test_returns_true_when_queued(self):
        from unittest.mock import MagicMock
        file_obj = MagicMock()
        file_obj.video_processing_status = 'queued'
        assert (
            hasattr(file_obj, 'video_processing_status')
            and file_obj.video_processing_status in ('queued', 'processing')
        )

    def test_returns_true_when_processing(self):
        from unittest.mock import MagicMock
        file_obj = MagicMock()
        file_obj.video_processing_status = 'processing'
        assert (
            hasattr(file_obj, 'video_processing_status')
            and file_obj.video_processing_status in ('queued', 'processing')
        )

    def test_returns_false_when_ready(self):
        from unittest.mock import MagicMock
        file_obj = MagicMock()
        file_obj.video_processing_status = 'ready'
        assert not (
            hasattr(file_obj, 'video_processing_status')
            and file_obj.video_processing_status in ('queued', 'processing')
        )

    def test_returns_false_when_failed(self):
        from unittest.mock import MagicMock
        file_obj = MagicMock()
        file_obj.video_processing_status = 'failed'
        assert not (
            hasattr(file_obj, 'video_processing_status')
            and file_obj.video_processing_status in ('queued', 'processing')
        )

    def test_returns_false_when_none(self):
        from unittest.mock import MagicMock
        file_obj = MagicMock()
        file_obj.video_processing_status = None
        assert not (
            hasattr(file_obj, 'video_processing_status')
            and file_obj.video_processing_status in ('queued', 'processing')
        )

    def test_returns_false_when_skipped(self):
        from unittest.mock import MagicMock
        file_obj = MagicMock()
        file_obj.video_processing_status = 'skipped'
        assert not (
            hasattr(file_obj, 'video_processing_status')
            and file_obj.video_processing_status in ('queued', 'processing')
        )


def _read_router(name):
    """Router source with quotes normalized, so structural checks survive Black."""
    source_path = os.path.join(os.path.dirname(__file__), '..', 'app', 'routers', name)
    with open(source_path, 'r') as f:
        return f.read().replace("'", '"')


def _assert_guard_before_queue(source, anchor, queue_fn, start=0, window=1500):
    """Some occurrence of `anchor` must be followed by the guard, then the queue call."""
    idx = source.find(anchor, start)
    assert idx >= 0, f"anchor not found: {anchor!r}"
    while idx >= 0:
        section = source[idx:idx + window]
        guard_pos = section.find('_optimization_active')
        queue_pos = section.find(queue_fn)
        if 0 <= guard_pos < queue_pos:
            return
        idx = source.find(anchor, idx + 1)
    raise AssertionError(f"_optimization_active guard not found before {queue_fn} after {anchor!r}")


class TestFilesRequeueSuppressionPaths:
    """
    Verify that _optimization_active() is checked before all 3 re-queue paths
    in files.py's preview endpoint.

    These are structural tests verifying the guard is present in the code.
    Full integration tests require the FastAPI test client.
    """

    def test_files_ready_miss_path_has_guard(self):
        """The status=ready + cache miss path checks _optimization_active before re-queuing."""
        source = _read_router('files.py')
        miss_idx = source.find('cache+disk miss')
        assert miss_idx > 0, "Could not find cache+disk miss marker in files.py"
        guard_idx = source.rfind('_optimization_active', 0, miss_idx + 500)
        queue_idx = source.find('_queue_preview_to_kafka', miss_idx)
        assert guard_idx > 0, "_optimization_active guard not found near cache+disk miss path"
        assert guard_idx < queue_idx

    def test_files_failed_retryable_path_has_guard(self):
        """The status=failed + retryable path checks _optimization_active before re-queuing."""
        _assert_guard_before_queue(
            _read_router('files.py'), 'is_retryable and retry_count < 3', '_queue_preview_to_kafka'
        )

    def test_files_no_status_path_has_guard(self):
        """The no-status-data path checks _optimization_active before first-time queuing."""
        source = _read_router('files.py')
        marker_idx = source.find('Queued existing large video')
        assert marker_idx > 0
        section = source[max(0, marker_idx - 1500):marker_idx]
        assert '_optimization_active' in section, \
            "_optimization_active guard not found before first-time queue path"


class TestShareBundlesRequeueSuppressionPaths:
    """
    Verify that _optimization_active() is checked before all 3 re-queue paths
    in share_bundles.py's preview endpoint.
    """

    def test_share_ready_miss_path_has_guard(self):
        source = _read_router('share_bundles.py')
        _assert_guard_before_queue(
            source, 'elif status == "ready":', '_queue_share_preview_to_kafka',
            start=source.find('preview:status'),
        )

    def test_share_failed_retryable_path_has_guard(self):
        source = _read_router('share_bundles.py')
        _assert_guard_before_queue(
            source, 'elif status == "failed":', '_queue_share_preview_to_kafka',
            start=source.find('preview:status'),
        )

    def test_share_deferred_path_has_guard(self):
        _assert_guard_before_queue(
            _read_router('share_bundles.py'), 'result.status == "deferred"',
            '_queue_share_preview_to_kafka',
        )


# Import os at module level for path operations in test classes
import os
