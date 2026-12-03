"""Auto-organizer: rule matching, folder creation and cluster application."""

from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest
from app.models.database import FileClusterAssignment, Folder, OrganizationCluster, OrganizationRule
from app.services.auto_organizer import AutoOrganizerService
from sqlalchemy import select

from tests.conftest import make_file, make_user

pytestmark = pytest.mark.ml


@pytest.fixture
def organizer():
    return AutoOrganizerService()


def rule(**kw):
    base = dict(
        pattern=None, file_extensions=None, keywords=None, date_range_days=None, date_field=None
    )
    base.update(kw)
    return SimpleNamespace(**base)


def obj(name, **kw):
    return SimpleNamespace(file_name=name, created_at=kw.get("created_at"), updated_at=None)


class TestMatching:
    def test_wildcard_is_anchored_and_case_insensitive(self, organizer):
        assert organizer._matches_pattern("Report.PDF", "*.pdf")
        assert not organizer._matches_pattern("report.pdf.exe", "*.pdf")
        assert organizer._matches_pattern("IMG_0001.jpg", "img_????.jpg")

    def test_pattern_is_not_a_regex(self, organizer):
        # Regex metacharacters are literal; nothing here may hang or match.
        assert not organizer._matches_pattern("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!", "(a+)+$")
        assert not organizer._matches_pattern("reportXpdf", "report.pdf")
        assert organizer._matches_pattern("report.pdf", "report.pdf")

    def test_extensions_accept_dotted_and_any_case(self, organizer):
        # The model documents extensions as [".pdf", ".docx"].
        assert organizer._file_matches_rule(obj("a.PDF"), rule(file_extensions=[".pdf"]))
        assert organizer._file_matches_rule(obj("a.docx"), rule(file_extensions=["DOCX"]))
        assert not organizer._file_matches_rule(obj("a.txt"), rule(file_extensions=[".pdf"]))
        assert not organizer._file_matches_rule(obj("noext"), rule(file_extensions=[".pdf"]))

    def test_keywords_and_dates(self, organizer):
        assert organizer._file_matches_rule(obj("Q3 Invoice.pdf"), rule(keywords=["invoice"]))
        assert not organizer._file_matches_rule(obj("photo.jpg"), rule(keywords=["invoice"]))
        old = obj("x", created_at=datetime.utcnow() - timedelta(days=40))
        new = obj("x", created_at=datetime.utcnow() - timedelta(days=1))
        r = rule(date_range_days=30, date_field="created_at")
        assert organizer._file_matches_rule(new, r)
        assert not organizer._file_matches_rule(old, r)

    def test_date_subfolders(self, organizer):
        f = obj("a", created_at=datetime(2025, 3, 9))
        assert organizer._get_target_path_for_file("/Docs", f, True) == "/Docs/2025/03"
        assert organizer._get_target_path_for_file("/Docs", f, False) == "/Docs"


# --------------------------------------------------------------------------- DB


async def _folders(db, user):
    res = await db.execute(select(Folder).where(Folder.user_id == user.id))
    return {f.path: f for f in res.scalars().all()}


async def test_get_or_create_folder_builds_absolute_chain(organizer, db_session, mock_user):
    root = Folder(user_id=mock_user.id, parent_id=None, name="/", path="/")
    db_session.add(root)
    await db_session.flush()

    leaf = await organizer._get_or_create_folder("Work/Reports/2024", mock_user.id, db_session)
    again = await organizer._get_or_create_folder("/Work/Reports/2024/", mock_user.id, db_session)

    folders = await _folders(db_session, mock_user)
    assert again.id == leaf.id
    assert set(folders) == {"/", "/Work", "/Work/Reports", "/Work/Reports/2024"}
    assert folders["/Work"].parent_id == root.id
    assert folders["/Work/Reports/2024"].parent_id == folders["/Work/Reports"].id
    assert folders["/Work/Reports"].name == "Reports"


async def test_get_or_create_folder_rejects_empty_path(organizer, db_session, mock_user):
    with pytest.raises(ValueError):
        await organizer._get_or_create_folder("/../", mock_user.id, db_session)


async def test_apply_rules_moves_matching_live_files(
    organizer, db_session, mock_user, mock_files, mock_rule
):
    pdf = next(f for f in mock_files if f.file_name.endswith(".pdf"))
    trashed = make_file(mock_user, "old.pdf", is_deleted=True)
    db_session.add(trashed)
    await db_session.flush()

    result = await organizer.apply_rules(mock_user.id, db_session)

    folders = await _folders(db_session, mock_user)
    assert result == {"rules_applied": 1, "files_organized": 1, "status": "success"}
    assert pdf.folder_id == folders["/Documents/PDF"].id
    assert trashed.folder_id is None
    assert mock_rule.files_organized == 1


async def test_higher_priority_rule_wins(organizer, db_session, mock_user, mock_files, mock_rule):
    low = OrganizationRule(
        user_id=mock_user.id,
        rule_name="everything",
        rule_type="pattern",
        pattern="*",
        target_folder_path="/Misc",
        priority=1,
        is_active=True,
    )
    db_session.add(low)
    await db_session.flush()

    await organizer.apply_rules(mock_user.id, db_session)

    folders = await _folders(db_session, mock_user)
    pdf = next(f for f in mock_files if f.file_name.endswith(".pdf"))
    others = [f for f in mock_files if f is not pdf]
    assert pdf.folder_id == folders["/Documents/PDF"].id
    assert all(f.folder_id == folders["/Misc"].id for f in others)
    assert low.files_organized == len(others)


async def test_apply_cluster_moves_only_owned_files(organizer, db_session, mock_user, mock_files):
    other = make_user(9)
    db_session.add(other)
    await db_session.flush()
    foreign = make_file(other, "foreign.pdf")
    db_session.add(foreign)

    cluster = OrganizationCluster(
        user_id=mock_user.id,
        cluster_id=0,
        cluster_name="Docs",
        algorithm="kmeans",
        suggested_folder_path="/Clustered/Docs",
    )
    db_session.add(cluster)
    await db_session.flush()
    for f in (mock_files[0], mock_files[1], foreign):
        db_session.add(
            FileClusterAssignment(file_id=f.id, cluster_id=cluster.id, user_id=mock_user.id)
        )
    await db_session.flush()

    result = await organizer.apply_cluster_organization(cluster.id, None, mock_user.id, db_session)

    target = (await _folders(db_session, mock_user))["/Clustered/Docs"]
    assert result["files_moved"] == 2
    assert mock_files[0].folder_id == mock_files[1].folder_id == target.id
    assert foreign.folder_id is None
    assert cluster.is_applied

    with pytest.raises(ValueError, match="already applied"):
        await organizer.apply_cluster_organization(cluster.id, None, mock_user.id, db_session)


async def test_apply_cluster_of_another_user_is_not_found(organizer, db_session, mock_user):
    other = make_user(8)
    db_session.add(other)
    await db_session.flush()
    cluster = OrganizationCluster(
        user_id=other.id, cluster_id=0, cluster_name="x", algorithm="kmeans"
    )
    db_session.add(cluster)
    await db_session.flush()
    with pytest.raises(ValueError, match="not found"):
        await organizer.apply_cluster_organization(cluster.id, "/x", mock_user.id, db_session)


async def test_session_fails_with_too_few_files(organizer, db_session, mock_user, mock_files):
    session = await organizer.create_organization_session(
        mock_user.id, "kmeans", 2, min_files=50, preview_only=True, db=db_session
    )
    assert session.status == "pending"
    with pytest.raises(ValueError, match="Insufficient files"):
        await organizer.run_ml_organization(session, db_session)
    assert session.status == "failed"
    assert "Insufficient files" in session.error_message
