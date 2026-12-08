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


def test_pack_id_filename_safe_roundtrip(tmp_path: Path):
    """D242：教师可读 packId 含 Windows 非法字符时，快照仍能落盘并可读回。"""
    (tmp_path / "classes" / "化工251").mkdir(parents=True)
    pack = "期末:作业?*"
    rep = S.write_tags_snapshot(tmp_path, CLASS, pack, [
        {"name": "张三", "number": "2023001", "tag": "copy"},
    ])
    assert rep["ok"], rep
    assert ":" not in Path(rep["path"]).name
    assert "?" not in Path(rep["path"]).name
    assert "*" not in Path(rep["path"]).name
    got = S.read_tags_snapshot(tmp_path, CLASS, pack)
    assert got["ok"]
    assert got["packId"] == pack
    assert got["students"][0]["tag"] == "copy"


def test_snapshot_io_error_returns_readable_snapshot_error(tmp_path: Path, monkeypatch):
    """D242：写盘 OSError 必须转成 SnapshotError，不能从 HTTP 线程抛出。"""
    (tmp_path / "classes" / "化工251").mkdir(parents=True)

    def boom(_path, _payload):
        raise OSError("disk full")

    monkeypatch.setattr(S, "_atomic_json", boom)
    try:
        S.write_tags_snapshot(tmp_path, CLASS, PACK, [
            {"name": "张三", "number": "2023001", "tag": "copy"},
        ])
    except S.SnapshotError as exc:
        assert "快照写盘失败" in str(exc)
        assert "disk full" in str(exc)
    else:  # pragma: no cover
        raise AssertionError("应抛出 SnapshotError")


def test_serve_snapshot_unexpected_error_is_json(tmp_path, monkeypatch):
    """D242：接口意外异常必须回 JSON 500，PWA 才不会只看到 Failed to fetch。"""
    import json
    import threading
    import urllib.error
    import urllib.request
    from http.server import ThreadingHTTPServer

    import assist.serve as Serve
    from assist.grading import snapshots as Snap

    ws = tmp_path / "ws"
    (ws / "classes" / "化工251").mkdir(parents=True)
    Serve._set_serve_ws(ws)
    Serve.Handler.ws = ws.resolve()
    Serve.Handler.token = ""

    def boom(*_args, **_kwargs):
        raise RuntimeError("boom from snapshot")

    monkeypatch.setattr(Snap, "write_tags_snapshot", boom)
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Serve.Handler)
    port = httpd.server_address[1]
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        body = json.dumps({
            "classDir": CLASS, "packId": PACK,
            "students": [{"name": "张三", "number": "2023001", "tag": "copy"}],
        }).encode()
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/roster/tags-snapshot", data=body,
            method="POST", headers={"Content-Type": "application/json"})
        try:
            urllib.request.urlopen(req, timeout=5)
            raised = False
            payload = {}
        except urllib.error.HTTPError as exc:
            raised = exc.code == 500
            payload = json.loads(exc.read())
        assert raised
        assert payload["ok"] is False
        assert "快照写入失败" in payload["error"]
        assert "boom from snapshot" in payload["error"]
    finally:
        httpd.shutdown()
        Serve._SERVE_WS = None
