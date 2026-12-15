"""D247：`POST /kb/write` 的 chapters 形状收口（现场「引擎样式写回失败：kind/chapters required」）。

教师现象与根因：
1. PWA 内存结构是 `book.chapters = [{name, rows}]`，而 serve 只认 `{sheet:[条目]}`
   → 每次「写回 problems.xlsx」都被拒；旧实现把拒绝拼进**成功**文案尾巴
   （"已写回 …；引擎样式写回失败：kind/chapters required"），随后用 SheetJS
   纯数据覆盖 xlsx —— 字体/边框/列宽/批注全丢，题图引用也跟着失真。
2. 现在：两种形状都接受；明确拒绝时返回**具体原因**（不再谎称缺参数）。
"""
from __future__ import annotations

import json
import threading
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

import pytest
from openpyxl import Workbook, load_workbook

from assist.files.kb_io import normalize_chapters, validate_sheet_name


# ---------------- normalize_chapters（纯函数） ----------------

def test_normalize_accepts_pwa_array():
    got = normalize_chapters([{"name": "chap01", "rows": [{"id": "chap01-01"}]},
                              {"name": "chap0203", "rows": []}], kind="problems")
    assert got == {"chap01": [{"id": "chap01-01"}], "chap0203": []}


def test_normalize_accepts_engine_dict():
    assert normalize_chapters({"chap04": [{"id": "a"}]}) == {"chap04": [{"id": "a"}]}


def test_normalize_alt_keys_and_errors():
    # items/chap 别名（CLI/AI agent 手写 JSON 常见）
    assert normalize_chapters([{"chap": "c1", "items": [{"id": "x"}]}]) == {"c1": [{"id": "x"}]}
    with pytest.raises(ValueError, match="缺少 name"):
        normalize_chapters([{"rows": []}], kind="problems")
    with pytest.raises(ValueError, match="必须是数组|缺少 rows"):
        normalize_chapters([{"name": "c1"}], kind="problems")
    with pytest.raises(ValueError, match="类型应为对象或数组"):
        normalize_chapters("nope", kind="problems")
    with pytest.raises(ValueError, match="缺少 chapters"):
        normalize_chapters(None, kind="problems")


def test_normalize_rejects_non_list_rows():
    with pytest.raises(ValueError):
        normalize_chapters({"c1": {"id": "x"}}, kind="problems")


# ---------------- serve /kb/write ----------------

@pytest.fixture()
def server(tmp_path):
    import assist.serve as S
    ws = tmp_path / "ws"
    (ws / "kb").mkdir(parents=True)
    wb = Workbook()
    sh = wb.active
    sh.title = "chap01"
    sh.append(["id", "content", "img_path", "page", "related", "type", "solution", "note"])
    sh.append(["01", "旧题", "fig/a.png", "", "", "计算", "旧答案", "旧备注"])
    wb.save(ws / "kb" / "problems.xlsx")
    S._set_serve_ws(ws)
    S.Handler.ws = ws.resolve()
    S.Handler.token = ""
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), S.Handler)
    port = httpd.server_address[1]
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{port}", ws
    finally:
        httpd.shutdown()
        S._SERVE_WS = None


def _post(base, path, obj):
    req = urllib.request.Request(base + path, data=json.dumps(obj).encode(),
                                headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


def test_kb_write_accepts_pwa_array_shape(server):
    """核心回归：PWA 传数组形状必须写成功（过去 400 kind/chapters required）。"""
    base, ws = server
    code, rep = _post(base, "/kb/write", {
        "kind": "problems",
        "chapters": [{"name": "chap01", "rows": [
            {"id": "chap01-01", "content": "新题", "img_path": "fig/b.png"},
            {"id": "chap01-02", "content": "第二题"},
        ]}],
    })
    assert code == 200 and rep["ok"], rep
    assert rep["chapters"] == 1 and rep["rows"] == 2
    wb = load_workbook(ws / "kb" / "problems.xlsx")
    sh = wb["chap01"]
    assert [sh.cell(2, c).value for c in (1, 2, 3)] == ["chap01-01", "新题", "fig/b.png"]
    assert [sh.cell(3, c).value for c in (1, 2)] == ["chap01-02", "第二题"]
    assert sh.max_row == 3
    wb.close()


def test_kb_write_still_accepts_dict_shape(server):
    base, ws = server
    code, rep = _post(base, "/kb/write",
                      {"kind": "problems", "chapters": {"chap01": [{"id": "x", "content": "字典"}]}})
    assert code == 200 and rep["ok"], rep
    wb = load_workbook(ws / "kb" / "problems.xlsx")
    assert wb["chap01"].cell(2, 2).value == "字典"
    wb.close()


def test_kb_write_error_is_specific_not_generic(server):
    """坏输入必须给出可读原因（而不是 "kind/chapters required"）。"""
    base, _ws = server
    code, rep = _post(base, "/kb/write", {"kind": "problems", "chapters": [{"rows": []}]})
    assert code == 400 and "缺少 name" in rep["error"], rep
    code, rep = _post(base, "/kb/write", {"kind": "problems", "chapters": 5})
    assert code == 400 and "类型" in rep["error"], rep
    code, rep = _post(base, "/kb/write", {"kind": "", "chapters": {}})
    assert code == 400 and "非法 kind" in rep["error"], rep


def test_kb_write_bad_sheet_name_reports_reason(server):
    base, _ws = server
    code, rep = _post(base, "/kb/write",
                      {"kind": "problems", "chapters": [{"name": "bad[name]", "rows": []}]})
    assert code == 500 and "章节名含非法字符" in rep["error"], rep


def test_kb_write_empty_chapters_does_not_wipe_silently(server):
    """空数组 = 合法语义（清空该 kind 的所有章）；但必须回显 0 题，便于前端确认。"""
    base, ws = server
    code, rep = _post(base, "/kb/write", {"kind": "problems", "chapters": []})
    assert code == 200 and rep["rows"] == 0 and rep["chapters"] == 0, rep
    wb = load_workbook(ws / "kb" / "problems.xlsx")
    assert wb.sheetnames == ["Sheet1"]      # kb_io 兜底：不留无 sheet 的工作簿
    wb.close()


def test_kb_write_snapshots_before_change(server):
    """写前 .history 快照仍要发生（覆盖可回滚）。"""
    base, ws = server
    code, _rep = _post(base, "/kb/write",
                       {"kind": "problems", "chapters": [{"name": "chap01",
                        "rows": [{"id": "chap01-09", "content": "改后"}]}]})
    assert code == 200
    snaps = list((ws / "kb" / ".history").glob("*/problems.xlsx"))
    assert snaps, "未生成 .history 快照"
    wb = load_workbook(snaps[0])
    assert wb["chap01"].cell(2, 2).value == "旧题"     # 快照里是旧内容
    wb.close()


def test_validate_sheet_name_unchanged():
    assert validate_sheet_name("chap01") == ""
    assert validate_sheet_name("a" * 32) != ""


# ---------------- img_path 往返：绝不把绝对路径写回 xlsx ----------------

def test_write_never_persists_absolute_img_path(tmp_path):
    """`read_xlsx` 会把题图解析成绝对路径；写回时必须折回 `<kb>/` 相对路径。

    否则 xlsx 被永久污染成某台机器的绝对路径（换机器/导出 zip/Windows 反斜杠
    下 `split('/')` 取不到 basename → 作业纸只剩占位框）。
    """
    from assist.files import kb_io
    ws = tmp_path / "ws"
    (ws / "kb" / "fig").mkdir(parents=True)
    (ws / "kb" / "fig" / "a.png").write_bytes(b"\x89PNG\r\n\x1a\n")
    wb = Workbook()
    sh = wb.active
    sh.title = "chap01"
    sh.append(["id", "content", "img_path", "page", "related", "type", "solution", "note"])
    sh.append(["01", "带图题", "fig/a.png", "", "", "计算", "", ""])
    wb.save(ws / "kb" / "problems.xlsx")

    kb = kb_io.read_kb(ws / "kb")["problems"]          # 这里 img_path 已是绝对路径
    abs_p = kb["chap01"][0]["img_path"]
    assert abs_p.startswith(str(ws.resolve()))         # 前提：确实被解析成绝对路径

    kb_io.write_chapters_preserving(ws / "kb" / "problems.xlsx", kb)
    wb2 = load_workbook(ws / "kb" / "problems.xlsx")
    assert wb2["chap01"].cell(2, 3).value == "fig/a.png"
    wb2.close()


def test_relative_img_path_accepted_unchanged(tmp_path):
    kb_dir = tmp_path / "kb"
    kb_dir.mkdir()
    p = tmp_path / "problems.xlsx"
    wb = Workbook()
    sh = wb.active
    sh.title = "chap01"
    sh.append(["id", "content", "img_path", "page", "related", "type", "solution", "note"])
    sh.append(["01", "x", "fig/a.png", "", "", "", "", ""])
    wb.save(p)
    from assist.files.kb_io import write_chapters_preserving
    write_chapters_preserving(p, {"chap01": [
        {"id": "01", "content": "x", "img_path": "fig/a.png"}]})
    wb2 = load_workbook(p)
    assert wb2["chap01"].cell(2, 3).value == "fig/a.png"
    wb2.close()


def test_windows_style_absolute_img_path_folded(tmp_path):
    from assist.files.kb_io import _kb_relative_img_path
    kb = tmp_path / "kb"
    assert _kb_relative_img_path(r"C:\ws\kb\fig\a.png", kb) == "fig/a.png"
    assert _kb_relative_img_path("D:/ws/kb/fig/b.png", kb) == "fig/b.png"
    assert _kb_relative_img_path("fig/c.png", kb) == "fig/c.png"
    assert _kb_relative_img_path("", kb) == ""
    assert _kb_relative_img_path(None, kb) is None


def test_cli_kb_write_accepts_pwa_array(tmp_path):
    """CLI 与 PWA 同口径（D137 parity）：--kind 时 chapters 也接受数组形状。"""
    import json
    from click.testing import CliRunner
    from assist.cli import cli
    ws = tmp_path / "ws"
    (ws / "kb").mkdir(parents=True)
    payload = tmp_path / "in.json"
    payload.write_text(json.dumps([
        {"name": "chap01", "rows": [{"id": "chap01-01", "content": "数组形状"}]},
    ], ensure_ascii=False), encoding="utf-8")
    r = CliRunner().invoke(cli, ["kb", "write", "--kind", "problems",
                                 "--input", str(payload), "-w", str(ws)])
    assert r.exit_code == 0, r.output
    wb = load_workbook(ws / "kb" / "problems.xlsx")
    assert wb["chap01"].cell(2, 2).value == "数组形状"
    wb.close()


def test_new_workbook_headers_start_at_column_a(tmp_path):
    """首次写回（xlsx 还不存在）时表头必须从 A 列开始（旧实现整体推到 B 列）。"""
    from assist.files.kb_io import write_chapters_preserving
    p = tmp_path / "problems.xlsx"
    write_chapters_preserving(p, {"chap01": [{"id": "chap01-01", "content": "第一题"}]})
    wb = load_workbook(p)
    sh = wb["chap01"]
    assert [sh.cell(1, c).value for c in range(1, 9)] == [
        "id", "content", "img_path", "page", "related", "type", "solution", "note"]
    assert sh.cell(2, 1).value == "chap01-01" and sh.cell(2, 2).value == "第一题"
    wb.close()


def test_apply_related_roundtrip_keeps_relative_img_path(tmp_path):
    """AI 知识点标注走 read_xlsx → write_chapters_preserving，同样不得污染 img_path。"""
    from assist.files import kb_io
    from assist.grading import rubric as RB
    ws = tmp_path / "ws"
    (ws / "kb" / "fig").mkdir(parents=True)
    (ws / "kb" / "fig" / "a.png").write_bytes(b"\x89PNG\r\n\x1a\n")
    wb = Workbook()
    sh = wb.active
    sh.title = "chap04"
    sh.append(["id", "content", "img_path", "page", "related", "type", "solution", "note"])
    sh.append(["01", "带图题", "fig/a.png", "", "", "计算", "", ""])
    wb.save(ws / "kb" / "problems.xlsx")

    qid = kb_io.read_kb(ws / "kb")["problems"]["chap04"][0]["id"]
    RB.apply_related(ws, [{"kb": "problems", "chap": "chap04", "qid": qid,
                           "related": "动量守恒", "meta": {"source": "ai"}}])
    wb2 = load_workbook(ws / "kb" / "problems.xlsx")
    assert wb2["chap04"].cell(2, 3).value == "fig/a.png"
    wb2.close()
