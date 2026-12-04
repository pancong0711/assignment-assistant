"""D241：批量手动打 tag 与 roster 快照的一致性。"""
from __future__ import annotations

from pathlib import Path

from assist.grading import snapshots as S

CLASS = "classes/化工251"
PACK = "homework1"


def test_snapshot_records_manual_tag_provenance(tmp_path: Path):
    (tmp_path / "classes" / "化工251").mkdir(parents=True)
    rep = S.write_tags_snapshot(tmp_path, CLASS, PACK, [
        {"name": "张三", "number": "2023001", "tag": "innovation",
         "composite": 88.5, "manualTag": True, "punish": False},
    ], force=True)
    assert rep["ok"]
    got = S.read_tags_snapshot(tmp_path, CLASS, PACK)
    assert got["students"][0]["tag"] == "innovation"
    assert got["students"][0]["manualTag"] is True
    assert got["students"][0]["composite"] == 88.5


def test_force_refresh_uses_new_manual_bulk_tag(tmp_path: Path):
    (tmp_path / "classes" / "化工251").mkdir(parents=True)
    S.write_tags_snapshot(tmp_path, CLASS, PACK, [
        {"name": "张三", "number": "2023001", "tag": "copy", "manualTag": False},
    ])
    # 模拟教师批量改成 innovation 后点「刷新快照」
    S.write_tags_snapshot(tmp_path, CLASS, PACK, [
        {"name": "张三", "number": "2023001", "tag": "innovation", "manualTag": True},
    ], source=S.SOURCE_MANUAL, force=True)
    got = S.read_tags_snapshot(tmp_path, CLASS, PACK)
    assert got["students"][0]["tag"] == "innovation"
    assert got["students"][0]["manualTag"] is True
    assert got["source"] == S.SOURCE_MANUAL


def test_frontend_batch_tag_uses_manual_semantics_and_snapshot_refresh():
    repo = Path(__file__).resolve().parents[2]
    view = (repo / "app/src/views/RosterView.vue").read_text(encoding="utf-8")
    assert "roster.setManualTag(roster.students[idx], batchTag.value)" in view
    assert "syncSnapshotAfterManualTag" in view
    assert "tag: x.tag" in view
    assert "manualTag: !!x.manualTag" in view
