"""D239：跨学生作答图片归属校验 / 自愈 / AI 转写前阻断。

教师现场：A 的作答图同时出现在 A、B 的 images[] 里，AI 把 A 的图片转写进 B，
tag 审计随之错位。测试只用合成文件，不含真实学生数据。
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from assist.grading import flow, inputs


def _workdir(tmp_path: Path) -> Path:
    return tmp_path / "review" / "11" / "22"


def _touch(d: Path, name: str, data: bytes = b"img") -> Path:
    p = d / name
    p.write_bytes(data)
    return p


def _manifest(d: Path, students: list[dict]) -> None:
    (d / "students.json").write_text(json.dumps({
        "classId": "11", "workId": "22", "className": "1班", "workName": "作业",
        "students": students,
    }, ensure_ascii=False), encoding="utf-8")


def test_read_review_students_drops_cross_student_manifest_image(tmp_path, monkeypatch):
    d = _workdir(tmp_path)
    d.mkdir(parents=True)
    a1 = _touch(d, "张三_1班+作业_p01.jpg", b"A1")
    a2 = _touch(d, "张三_1班+作业_p02.jpg", b"A2")
    b1 = _touch(d, "李四_1班+作业_p01.jpg", b"B1")
    # 模拟 manifest 写串：李四的 images[] 里混入了张三的 a1
    _manifest(d, [
        {"name": "张三", "workAnswerId": "1", "images": [a1.name, a2.name]},
        {"name": "李四", "workAnswerId": "2", "images": [a1.name, b1.name]},
    ])
    monkeypatch.setattr(inputs, "review_dir_for", lambda _c, _w: d)
    _d, rows = inputs.read_review_students("11", "22")
    by = {r["name"]: [Path(x).name for x in r["images"]] for r in rows}
    assert by["张三"] == [a1.name, a2.name]
    assert by["李四"] == [b1.name]              # 张三的图被过滤，不串给李四


def test_read_review_students_restores_by_filename_when_manifest_all_wrong(tmp_path, monkeypatch):
    d = _workdir(tmp_path)
    d.mkdir(parents=True)
    a1 = _touch(d, "张三_1班+作业_p01.jpg", b"A1")
    b1 = _touch(d, "李四_1班+作业_p01.jpg", b"B1")
    _manifest(d, [
        {"name": "张三", "workAnswerId": "1", "images": [b1.name]},
        {"name": "李四", "workAnswerId": "2", "images": [a1.name]},
    ])
    monkeypatch.setattr(inputs, "review_dir_for", lambda _c, _w: d)
    _d, rows = inputs.read_review_students("11", "22")
    by = {r["name"]: [Path(x).name for x in r["images"]] for r in rows}
    # 两人的 manifest 图都不属于自己 → 各自按确定性文件名恢复
    assert by["张三"] == [a1.name]
    assert by["李四"] == [b1.name]


def test_read_review_students_keeps_images_when_class_work_contain_underscore(tmp_path, monkeypatch):
    """班级/作业名含 `_` 时，精确后缀匹配不能把合法图片误判成别人的图。"""
    d = _workdir(tmp_path)
    d.mkdir(parents=True)
    fn = "张三_1_班+作_业_p01.jpg"
    _touch(d, fn, b"A1")
    (d / "students.json").write_text(json.dumps({
        "classId": "11", "workId": "22", "className": "1_班", "workName": "作_业",
        "students": [{"name": "张三", "workAnswerId": "1", "images": [fn]}],
    }, ensure_ascii=False), encoding="utf-8")
    monkeypatch.setattr(inputs, "review_dir_for", lambda _c, _w: d)
    _d, rows = inputs.read_review_students("11", "22")
    assert [Path(x).name for x in rows[0]["images"]] == [fn]


def test_verify_review_names_reports_cross_student_conflicts(tmp_path, monkeypatch):
    d = _workdir(tmp_path)
    d.mkdir(parents=True)
    a1 = _touch(d, "张三_1班+作业_p01.jpg", b"SAME")
    b1 = _touch(d, "李四_1班+作业_p01.jpg", b"SAME")
    _manifest(d, [
        {"name": "张三", "workAnswerId": "1", "images": [a1.name]},
        {"name": "李四", "workAnswerId": "1", "images": [b1.name]},
    ])
    monkeypatch.setattr(inputs, "review_dir_for", lambda _c, _w: d)
    rep = inputs.verify_review_names("11", "22")
    assert rep["crossStudentConflict"] is True
    assert rep["duplicateImageContents"]
    assert rep["duplicateWorkAnswerIds"]


def test_transcribe_guard_blocks_same_content_for_two_students(tmp_path):
    a = _touch(tmp_path, "a.jpg", b"SAME")
    b = _touch(tmp_path, "b.jpg", b"SAME")
    with pytest.raises(flow.GradingInputError) as exc:
        flow._assert_no_cross_student_images({"张三": [a], "李四": [b]})
    assert "跨学生重复" in str(exc.value)
    assert "张三" in str(exc.value) and "李四" in str(exc.value)


def test_transcribe_guard_allows_same_student_multi_page_duplicate(tmp_path):
    a = _touch(tmp_path, "a1.jpg", b"SAME")
    a2 = _touch(tmp_path, "a2.jpg", b"SAME")
    flow._assert_no_cross_student_images({"张三": [a, a2]})


def test_filename_owner_supports_underscore_in_student_name():
    got = inputs._parse_filename_student("张_三_1班+物理作业_p02.png")
    assert got and got["name"] == "张_三"


def test_comments_only_preserves_existing_answer_images():
    """仅更新批语不能把 manifest 的作答图引用清空（D239 回归）。"""
    src = (Path(__file__).resolve().parents[1]
           / "src/assist/xxt/review_download.py").read_text(encoding="utf-8")
    assert "仅更新批语/分数时**必须保留原有作答图引用**" in src
    assert 'imgs = [x for x in (old_st.get("images") or []) if (wdir / x).is_file()]' in src
