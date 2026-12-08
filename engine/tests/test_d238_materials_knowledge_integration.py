"""D238：课堂资料多文件知识点建议合并 + AI 概念级整合 + 课程知识点集合。

覆盖：
1. 不同文件的 AI 建议先累加，不互相替换；同文件集合重跑只替换自己的批次；
2. AI 整合做语义去重，并保留别名/来源/证据；模型漏项有确定性兜底；
3. 章级确认使用整合结果（不再使用原始重复候选）；
4. 全课程整合跨章汇总；教师确认后冻结 md/json 并幂等同步受控词表；
5. serve 端点真正传递 scope/provider/model，课程知识候选可预览/确认。
"""
from __future__ import annotations

import json
import socket
import threading
import time
import urllib.request
from pathlib import Path

import pytest

from assist.files import materials as M


class _Client:
    def __init__(self, payload: dict):
        self.payload = payload
        self.prompts: list[str] = []

    def chat(self, *, system_prompt, user_text, model=None, **kw):
        self.prompts.append(user_text)
        return json.dumps(self.payload, ensure_ascii=False)


@pytest.fixture()
def ws(tmp_path: Path) -> Path:
    (tmp_path / "kb").mkdir()
    return tmp_path


def _prep(ws: Path, chap: str, files: dict[str, str]) -> None:
    d = M.ensure_chap(ws, chap)
    for name, text in files.items():
        (d / "_source" / name).write_text(text, encoding="utf-8")
    rep = M.extract_chap(ws, chap)
    assert rep["ok"], rep


def _suggest(client_payload: dict, ws: Path, chap: str, files: list[str]) -> dict:
    return M.suggest_knowledge(_Client(client_payload), ws, chap, files=files)


def test_suggestions_from_different_files_accumulate_and_same_scope_replaces(ws: Path):
    _prep(ws, "chap04", {"a.md": "动量守恒定律", "b.md": "完全弹性碰撞"})
    r1 = _suggest({"knowledge": [
        {"term": "动量守恒定律", "aliases": ["动量守恒"], "importance": "core",
         "topic": "动量定理", "evidence": "a.md 第1页"}], "logic": []},
        ws, "chap04", ["_source/a.md"])
    assert r1["batch_count"] == 1 and r1["replacedBatch"] is False
    r2 = _suggest({"knowledge": [
        {"term": "完全弹性碰撞", "aliases": ["弹性碰撞"], "importance": "core",
         "topic": "碰撞问题", "evidence": "b.md 第1页"}], "logic": []},
        ws, "chap04", ["_source/b.md"])
    assert r2["batch_count"] == 2
    data = json.loads((M.chap_dir(ws, "chap04") / M.KNOW_AI).read_text(encoding="utf-8"))
    assert [k["term"] for k in data["knowledge"]] == ["动量守恒定律", "完全弹性碰撞"]
    assert all(k["source_files"] for k in data["knowledge"])

    # 同一个文件集合重跑（例如改了文件后重识别）只替换自己的批次，不叠旧结果。
    r3 = _suggest({"knowledge": [
        {"term": "动量守恒", "aliases": [], "importance": "core",
         "topic": "动量定理", "evidence": "a.md 修订版"}], "logic": []},
        ws, "chap04", ["_source/a.md"])
    assert r3["batch_count"] == 2 and r3["replacedBatch"] is True
    data = json.loads((M.chap_dir(ws, "chap04") / M.KNOW_AI).read_text(encoding="utf-8"))
    terms = [k["term"] for k in data["knowledge"]]
    assert "动量守恒" in terms and "动量守恒定律" not in terms
    assert "完全弹性碰撞" in terms, "其他文件的建议不应被本次重跑覆盖"


def test_chapter_ai_integration_merges_aliases_and_keeps_unmatched(ws: Path):
    _prep(ws, "chap04", {"a.md": "动量守恒定律", "b.md": "完全弹性碰撞；恢复系数"})
    _suggest({"knowledge": [
        {"term": "动量守恒定律", "aliases": ["动量守恒"], "importance": "core",
         "topic": "动量定理", "evidence": "a.md 第1页"}], "logic": []},
        ws, "chap04", ["_source/a.md"])
    _suggest({"knowledge": [
        {"term": "完全弹性碰撞", "aliases": ["弹性碰撞"], "importance": "core",
         "topic": "碰撞问题", "evidence": "b.md 第1页"},
        {"term": "恢复系数", "aliases": [], "importance": "supporting",
         "topic": "碰撞问题", "evidence": "b.md 第2页"}], "logic": []},
        ws, "chap04", ["_source/b.md"])

    # 模型只返回“合并后的动量守恒”，故意漏掉另外两个候选：必须兜底补回。
    integrator = _Client({
        "knowledge": [{
            "term": "动量守恒", "aliases": ["动量守恒定律"],
            "chapter": "chap04", "chapters": ["chap04"],
            "topic": "动量定理", "importance": "core",
            "evidence": ["a.md 第1页"],
            "source_files": ["_source/a.md"],
            "source_terms": ["动量守恒定律", "动量守恒"],
        }],
        "logic": [{"from": "动量守恒定律", "to": "完全弹性碰撞", "note": "碰撞过程"}],
    })
    rep = M.integrate_knowledge(integrator, ws, scope="chapter", chap="chap04")
    assert rep["ok"] and rep["term_count"] == 3
    terms = {k["term"]: k for k in rep["knowledge"]}
    assert "动量守恒" in terms
    assert terms["动量守恒"]["aliases"] == ["动量守恒定律"]
    assert "完全弹性碰撞" in terms and "恢复系数" in terms
    assert terms["动量守恒"]["id"].startswith("kp-")
    assert terms["动量守恒"]["source_files"] == ["_source/a.md"]
    assert terms["动量守恒"]["evidence"] == ["a.md 第1页"]

    # 确认生效读取的是整合结果，别名/来源都进入批阅依据。
    conf = M.confirm_knowledge(ws, "chap04")
    assert conf["ok"] and conf["used_integration"] is True
    md = (M.chap_dir(ws, "chap04") / M.KNOW_MD).read_text(encoding="utf-8")
    assert "**动量守恒**（别名：动量守恒定律）" in md
    assert "完全弹性碰撞" in md and "恢复系数" in md


def test_course_integration_across_chapters_then_confirm_syncs_vocab(ws: Path):
    _prep(ws, "chap04", {"a.md": "动量守恒定律"})
    _prep(ws, "chap05", {"b.md": "动量守恒"})
    _suggest({"knowledge": [
        {"term": "动量守恒", "aliases": ["动量守恒定律"], "importance": "core",
         "topic": "动量定理", "evidence": "chap04 第1页"}], "logic": []},
        ws, "chap04", ["_source/a.md"])
    _suggest({"knowledge": [
        {"term": "动量守恒", "aliases": [], "importance": "core",
         "topic": "动量定理", "evidence": "chap05 第1页"}], "logic": []},
        ws, "chap05", ["_source/b.md"])

    integrator = _Client({
        "knowledge": [{
            "term": "动量守恒", "aliases": ["动量守恒定律"],
            "chapter": "chap04", "chapters": ["chap04", "chap05"],
            "topic": "动量定理", "importance": "core",
            "evidence": ["chap04 第1页", "chap05 第1页"],
            "source_files": ["_source/a.md", "_source/b.md"],
            "source_terms": ["动量守恒", "动量守恒定律"],
        }],
        "logic": [],
    })
    rep = M.integrate_knowledge(integrator, ws, scope="course")
    assert rep["ok"] and rep["chapters"] == ["chap04", "chap05"]
    assert rep["term_count"] == 1
    course_ai = ws / "materials" / "_course" / M.COURSE_KNOW_AI
    assert course_ai.is_file()
    summary = M.course_knowledge_summary(ws)
    assert summary["hasCandidate"] and summary["termCount"] == 1
    assert "课程知识点集合" in summary["preview"]

    conf = M.confirm_course_knowledge(ws, confirmed_by="test")
    assert conf["ok"] and conf["terms"] == 1
    assert (ws / "materials" / "_course" / M.COURSE_KNOW_MD).is_file()
    assert (ws / "materials" / "_course" / M.COURSE_KNOW_JSON).is_file()
    vocab = json.loads((ws / "knowledge-terms.json").read_text(encoding="utf-8"))
    assert len(vocab["terms"]) == 1
    v = vocab["terms"][0]
    assert v["term"] == "动量守恒" and v["aliases"] == ["动量守恒定律"]
    assert v["chapters"] == ["chap04", "chap05"]
    assert v["id"].startswith("kp-")
    assert set(v["source_files"]) == {"_source/a.md", "_source/b.md"}

    # 重复确认默认不覆盖；强制覆盖也必须幂等（词表不新增重复概念）。
    assert M.confirm_course_knowledge(ws)["ok"] is False
    conf2 = M.confirm_course_knowledge(ws, force=True, confirmed_by="test")
    assert conf2["ok"] is True
    vocab2 = json.loads((ws / "knowledge-terms.json").read_text(encoding="utf-8"))
    assert len(vocab2["terms"]) == 1


def test_merge_course_terms_preserves_existing_human_canonical_and_id(ws: Path):
    from assist.grading import vocab as V
    V.save_vocab(ws, {"version": 1, "terms": [{
        "term": "动量守恒", "aliases": ["动量守恒定律"], "source": "human",
        "chapter": "chap04", "topic": "", "count": 7, "id": "kp-human-001",
    }]})
    rep = V.merge_course_terms(ws, [{
        "term": "动量守恒定律", "aliases": ["动量守恒律"],
        "chapters": ["chap04", "chap05"], "topic": "动量定理",
        "source_files": ["_source/a.md"], "evidence": ["第1页"],
        "id": "kp-ai-other", "importance": "core",
    }])
    assert rep["ok"]
    v = json.loads((ws / "knowledge-terms.json").read_text(encoding="utf-8"))["terms"][0]
    assert v["term"] == "动量守恒"          # 不覆盖教师规范名
    assert v["id"] == "kp-human-001"        # 保留稳定 id
    assert "动量守恒律" in v["aliases"]
    assert v["chapters"] == ["chap04", "chap05"]
    assert v["count"] == 7 and v["source"] == "human"


def test_serve_materials_integrate_passes_scope_and_provider(ws: Path, monkeypatch):
    from assist import serve as S
    from assist.grading import llm as L
    from assist.grading import providers as P

    seen: dict = {}

    def fake_build(ws_arg, provider="", model="", **kw):
        seen["provider"] = provider
        seen["model"] = model
        return object(), (model or "used-model")

    def fake_integrate(client, ws_arg, **kw):
        seen.update(kw)
        return {"ok": True, "scope": kw.get("scope"), "term_count": 2,
                "raw_term_count": 5, "knowledge": [], "logic": []}

    monkeypatch.setattr(L, "build_client_for", fake_build)
    monkeypatch.setattr(M, "integrate_knowledge", fake_integrate)
    monkeypatch.setattr(P, "effective_endpoint_info",
                        lambda *a, **k: {"ok": True, "provider": "picked-provider",
                                        "model": "picked-model", "warnings": []})
    S.Handler.ws = ws
    S.Handler.token = ""
    s0 = socket.socket(); s0.bind(("127.0.0.1", 0)); port = s0.getsockname()[1]; s0.close()
    httpd = S.ThreadingHTTPServer(("127.0.0.1", port), S.Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    time.sleep(0.2)
    try:
        body = json.dumps({"scope": "course", "provider": "picked-provider",
                           "model": "picked-model"}).encode("utf-8")
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/materials/integrate", data=body, method="POST",
            headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=5) as r:
            out = json.loads(r.read().decode())
    finally:
        httpd.shutdown()
    assert out["ok"] is True and out["scope"] == "course"
    assert seen["scope"] == "course" and seen["provider"] == "picked-provider"
    assert seen["model"] == "picked-model"
    assert out["provider"] == "picked-provider"


def test_serve_course_knowledge_preview_and_confirm(ws: Path):
    from assist import serve as S
    payload = {
        "version": 1, "scope": "course", "chap": "course",
        "generatedAt": "2026-11-27 10:00:00",
        "term_count": 1, "raw_term_count": 2,
        "chapters": ["chap04"],
        "knowledge": [{
            "id": "kp-test-001", "term": "动量守恒", "aliases": ["动量守恒定律"],
            "chapter": "chap04", "chapters": ["chap04"], "topic": "动量定理",
            "importance": "core", "evidence": ["第1页"],
            "source_files": ["_source/a.md"], "source_terms": ["动量守恒"],
        }],
        "logic": [],
    }
    course_dir = ws / "materials" / "_course"
    course_dir.mkdir(parents=True)
    (course_dir / M.COURSE_KNOW_AI).write_text(
        json.dumps(payload, ensure_ascii=False), encoding="utf-8")

    S.Handler.ws = ws
    S.Handler.token = ""
    s0 = socket.socket(); s0.bind(("127.0.0.1", 0)); port = s0.getsockname()[1]; s0.close()
    httpd = S.ThreadingHTTPServer(("127.0.0.1", port), S.Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    time.sleep(0.2)
    try:
        with urllib.request.urlopen(
                f"http://127.0.0.1:{port}/materials/course-knowledge?preview=1",
                timeout=5) as r:
            summary = json.loads(r.read().decode())
        assert summary["ok"] and summary["hasCandidate"]
        assert summary["termCount"] == 1 and "课程知识点集合" in summary["preview"]

        body = json.dumps({"confirm": "teacher:pwa"}).encode("utf-8")
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/materials/course-confirm", data=body,
            method="POST", headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=5) as r:
            conf = json.loads(r.read().decode())
    finally:
        httpd.shutdown()
    assert conf["ok"] is True and conf["terms"] == 1
    vocab = json.loads((ws / "knowledge-terms.json").read_text(encoding="utf-8"))
    assert vocab["terms"][0]["term"] == "动量守恒"
    assert vocab["terms"][0]["id"] == "kp-test-001"
