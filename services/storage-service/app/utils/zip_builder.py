"""
Shared ZIP builder utility for bundle and folder downloads.

Strategy:
- total_size < MEMORY_THRESHOLD (500 MB): build ZIP in memory (fast, no disk I/O)
- total_size >= MEMORY_THRESHOLD: build ZIP to a temp file on disk, stream back

Both paths return a FastAPI Response with correct Content-Length.
"""

import base64
import io
import logging
import os
import tempfile
import zipfile
from typing import List, Optional, Tuple

from fastapi.responses import FileResponse, Response
from starlette.background import BackgroundTask

logger = logging.getLogger(__name__)

MEMORY_THRESHOLD = 500 * 1024 * 1024  # 500 MB


class ZipFileEntry:
    """Represents a single file to be added to the ZIP."""

    __slots__ = ("file_obj", "zip_path")

    def __init__(self, file_obj, zip_path: str):
        self.file_obj = file_obj
        self.zip_path = zip_path


async def _read_file_content(file_obj, encryption_service) -> Optional[bytes]:
    """Read, decrypt, and decompress a single file. Returns None on failure.

    ``file_obj`` should be a ``ResolvedFileView`` so dedup references read the
    referenced file's storage.
    """
    try:
        # Unencrypted CAS files have no wrapped key.
        file_key = (
            encryption_service.decrypt_key(file_obj.encryption_key)
            if file_obj.encryption_key
            else None
        )

        if file_obj.storage_type == "inline":
            encrypted_data = base64.b64decode(file_obj.storage_key)
            content = encryption_service.decrypt_file(encrypted_data, file_key)
        elif (
            file_obj.storage_type == "single"
            and file_obj.object_path
            and os.path.exists(file_obj.object_path)
        ):
            with open(file_obj.object_path, "rb") as f:
                encrypted_data = f.read()
            content = encryption_service.decrypt_file(encrypted_data, file_key)
        elif file_obj.storage_type in ("chunked", "content_addressed"):
            # Chunked and dedup (CAS) files: reuse the download decoder, which
            # handles per-chunk compression and convergent decryption.
            content = await _read_chunked_file(file_obj, file_key, encryption_service)
            if content is None:
                return None
            return content
        else:
            logger.warning(
                f"Skipping file {file_obj.id} — unsupported storage type '{file_obj.storage_type}'"
            )
            return None

        # Handle compression
        if (
            file_obj.file_metadata
            and isinstance(file_obj.file_metadata, dict)
            and file_obj.file_metadata.get("compressed", False)
        ):
            from .compression import decompressor

            content = decompressor.decompress(content)

        return content
    except Exception as e:
        logger.error(f"Error reading file {file_obj.id}: {e}")
        return None


async def _read_chunked_file(file_obj, file_key, encryption_service) -> Optional[bytes]:
    """Reassemble a chunked or content-addressed (CAS) file into one buffer.

    Previously this misread ``chunk_info`` (CAS ``blocks``/``stored_blocks`` are
    lists of dicts; chunked files use ``count``/``paths``) and decrypted CAS
    blocks with the file key, so every chunked and dedup file was silently
    dropped from ZIP downloads.
    """
    from ..routers.files import stream_chunked_range

    try:
        size = file_obj.file_size or 0
        if size <= 0:
            return b""
        parts = []
        async for part in stream_chunked_range(file_obj, 0, size - 1, file_key, encryption_service):
            parts.append(part)
        content = b"".join(parts)
        if len(content) != size:
            logger.warning(
                f"Size mismatch reassembling {file_obj.id}: expected={size} got={len(content)}"
            )
            return None
        return content
    except Exception as e:
        logger.error(f"Error reassembling chunked file {file_obj.id}: {e}")
        return None


async def build_zip_response(
    entries: List[ZipFileEntry],
    encryption_service,
    zip_filename: str,
) -> Response:
    """
    Build a ZIP from the given file entries and return a FastAPI Response.

    Uses in-memory buffer for small total sizes, temp file for large ones.
    """
    # Estimate total size from file metadata
    total_size = sum(getattr(e.file_obj, "file_size", 0) or 0 for e in entries)

    if total_size < MEMORY_THRESHOLD:
        return await _build_zip_in_memory(entries, encryption_service, zip_filename)
    else:
        return await _build_zip_on_disk(entries, encryption_service, zip_filename)


async def _build_zip_in_memory(
    entries: List[ZipFileEntry],
    encryption_service,
    zip_filename: str,
) -> Response:
    """Build ZIP in an in-memory BytesIO buffer."""
    zip_buffer = io.BytesIO()
    files_added = 0

    with zipfile.ZipFile(zip_buffer, "w", zipfile.ZIP_DEFLATED) as zf:
        for entry in entries:
            content = await _read_file_content(entry.file_obj, encryption_service)
            if content is not None:
                zf.writestr(entry.zip_path, content)
                files_added += 1
                # Free content immediately
                del content

    zip_bytes = zip_buffer.getvalue()
    zip_buffer.close()

    if files_added == 0:
        from fastapi import HTTPException

        raise HTTPException(
            status_code=500, detail="Failed to create ZIP — no files could be processed"
        )

    return Response(
        content=zip_bytes,
        media_type="application/zip",
        headers={
            "Content-Disposition": f'attachment; filename="{zip_filename}"',
            "Content-Length": str(len(zip_bytes)),
        },
    )


async def _build_zip_on_disk(
    entries: List[ZipFileEntry],
    encryption_service,
    zip_filename: str,
) -> Response:
    """Build ZIP to a temp file on disk, then stream it back."""
    tmp_fd, tmp_path = tempfile.mkstemp(suffix=".zip")
    files_added = 0

    try:
        with os.fdopen(tmp_fd, "wb") as tmp_file:
            with zipfile.ZipFile(tmp_file, "w", zipfile.ZIP_DEFLATED) as zf:
                for entry in entries:
                    content = await _read_file_content(entry.file_obj, encryption_service)
                    if content is not None:
                        zf.writestr(entry.zip_path, content)
                        files_added += 1
                        del content

        if files_added == 0:
            from fastapi import HTTPException

            raise HTTPException(
                status_code=500, detail="Failed to create ZIP — no files could be processed"
            )

        zip_size = os.path.getsize(tmp_path)
        logger.info(f"Built ZIP on disk: {zip_filename} ({zip_size} bytes, {files_added} files)")

        return FileResponse(
            path=tmp_path,
            media_type="application/zip",
            filename=zip_filename,
            background=BackgroundTask(_cleanup_temp_file, tmp_path),
        )
    except Exception:
        # Clean up on error
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)
        raise


def _cleanup_temp_file(path: str):
    """Delete temp file after response is sent."""
    try:
        if os.path.exists(path):
            os.unlink(path)
            logger.debug(f"Cleaned up temp ZIP: {path}")
    except OSError as e:
        logger.warning(f"Failed to clean up temp ZIP {path}: {e}")
