"""End-to-end ML feature flows through the real HTTP routes."""

import pytest
from app.models.database import Folder
from sqlalchemy import select

pytestmark = [pytest.mark.integration, pytest.mark.ml]


async def test_rule_create_apply_flow(async_client, db_session, mock_user, mock_files):
    """Create a rule over HTTP, apply it, and see files land in the folder tree."""
    db_session.add(Folder(user_id=mock_user.id, parent_id=None, name="/", path="/"))
    await db_session.flush()

    r = await async_client.post(
        "/api/v1/organization/rules",
        json={
            "rule_name": "Media",
            "rule_type": "extension",
            "file_extensions": [".jpg", ".MP4"],
            "target_folder_path": "Media/Inbox",
            "priority": 5,
        },
    )
    assert r.status_code == 200, r.text

    r = await async_client.post("/api/v1/organization/rules/apply")
    assert r.status_code == 200, r.text
    assert r.json()["files_organized"] == 2

    folders = {
        f.path: f
        for f in (await db_session.execute(select(Folder).where(Folder.user_id == mock_user.id)))
        .scalars()
        .all()
    }
    assert {"/Media", "/Media/Inbox"} <= set(folders)
    moved = {f.file_name for f in mock_files if f.folder_id == folders["/Media/Inbox"].id}
    assert moved == {"photo.jpg", "clip.mp4"}

    rules = (await async_client.get("/api/v1/organization/rules")).json()
    assert rules[0]["files_organized"] == 2


async def test_usage_history_to_stats_flow(async_client, mock_usage_history):
    history = (await async_client.get("/api/v1/quota/history?days=30")).json()
    stats = (await async_client.get("/api/v1/quota/stats")).json()
    assert stats["trends"]["data_points"] == history["total_points"]
    assert stats["predictions"]["available"] is False
