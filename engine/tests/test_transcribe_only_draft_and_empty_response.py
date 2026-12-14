"""回归：仅转写不误报评阅草稿失败；模型空响应给可诊断错误并降级格式。"""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from assist.grading import transcribe as T
from assist.grading.llm import LLMClient, LLMEmptyResponseError


def _valid_transcript() -> dict:
    return {
        "items": [{
            "no": "1",
            "printed_question": "",
            "answer": "42",
            "diagrams": [],
        }],
        "unmatched_notes": "",
        "quality": {"handwriting": "ok", "clarity": "ok", "organization": "ok"},
    }


def test_transcribe_only_does_not_attempt_evaluation_draft_persist(tmp_path, monkeypatch):
    """仅转写时 evaluations/ 本就不存在，不能报“无评阅产物”。"""
    from assist.grading import flow

    ws = tmp_path
    tp = ws / "t1.taskpad.json"
    tp.write_text(json.dumps({
        "id": "t1",
        "class_dir": "classes/A",
        "grade": {"steps": ["transcribe"]},
    }), encoding="utf-8")
    plan = {
        "taskId": "t1", "classDir": "classes/A", "classId": "c1", "workId": "w1",
        "students": [{"name": "张三", "workAnswerId": "wa1", "images": ["/x/a.jpg"]}],
    }

    def fake_batch(client, items, out_dir, **kw):
        out_dir.mkdir(parents=True, exist_ok=True)
        out = out_dir / "张三.json"
        out.write_text(json.dumps({
            "student": "张三", "markdown": "成功转写", "model": "fake",
        }, ensure_ascii=False), encoding="utf-8")
        return {"total": 1, "failed": 0,
                "items": [{"id": "张三", "ok": True, "out": str(out)}]}

    monkeypatch.setattr("assist.grading.transcribe.transcribe_batch", fake_batch)
    monkeypatch.setattr("assist.grading.llm.LLMClient.__init__", lambda self, **k: None)

    rec = flow.run_task(tp, ws, plan=plan)

    assert rec["steps_done"] == ["transcribe"]
    assert "draft_persist" not in rec, rec.get("draft_persist")


def test_extract_text_empty_response_is_actionable():
    """空 content 不能只留下 json.loads 的 char 0 错误。"""
    client = LLMClient.__new__(LLMClient)
    data = {"choices": [{
        "finish_reason": "length",
        "message": {"content": "", "reasoning_content": "思考了 100 字"},
    }]}
    with pytest.raises(LLMEmptyResponseError, match="空内容") as exc:
        client.extract_text(data)
    msg = str(exc.value)
    assert "finish_reason='length'" in msg
    assert "reasoning_content=9 字" in msg


class _SeqVisionClient:
    transcription_model = "fake-vision"
    last_image_meta: list = []

    def __init__(self, responses: list[str]):
        self.responses = list(responses)
        self.calls: list[dict | None] = []
        self.max_tokens: list[int] = []

    def chat_with_images(self, **kwargs) -> str:
        self.calls.append(kwargs.get("response_format"))
        self.max_tokens.append(int(kwargs.get("max_tokens") or 0))
        if not self.responses:
            return ""
        return self.responses.pop(0)


def test_transcribe_empty_response_falls_back_to_next_format(tmp_path, monkeypatch):
    """空响应应换 response_format 档位重试，而不是在同一档重复撞空串。"""
    monkeypatch.setattr(T.time, "sleep", lambda _x: None)
    client = _SeqVisionClient([
        "",
        json.dumps(_valid_transcript(), ensure_ascii=False),
    ])

    out = T.transcribe_student(client, [Path("a.png")], "张三", tmp_path)
    data = json.loads(out.read_text(encoding="utf-8"))

    assert data["student"] == "张三"
    assert len(client.calls) == 2
    assert client.calls[0]["type"] == "json_schema"
    assert client.calls[1] == {"type": "json_object"}


def test_transcribe_all_empty_reports_empty_response_not_json_decode(tmp_path, monkeypatch):
    """三档都返回空时，最终错误必须说明“模型没有返回内容”。"""
    monkeypatch.setattr(T.time, "sleep", lambda _x: None)
    client = _SeqVisionClient(["", "   ", "\n"])

    with pytest.raises(RuntimeError, match="模型返回空内容") as exc:
        T.transcribe_student(client, [Path("a.png")], "学生丙", tmp_path)

    msg = str(exc.value)
    assert "Expecting value" not in msg
    assert "学生丙" in msg
    assert len(client.calls) == T._TRANSCRIBE_ATTEMPTS


def test_transcribe_length_limited_escalates_max_tokens(tmp_path, monkeypatch):
    """finish_reason=length 表示思考占满输出：应翻倍 max_tokens 重试。"""
    monkeypatch.setattr(T.time, "sleep", lambda _x: None)
    client = _SeqVisionClient([])

    def chat_with_images(**kwargs):
        client.calls.append(kwargs.get("response_format"))
        client.max_tokens.append(int(kwargs.get("max_tokens") or 0))
        if len(client.max_tokens) == 1:
            raise LLMEmptyResponseError(
                "LLM 返回空内容（finish_reason='length'；reasoning_content=27303 字）",
                finish_reason="length", reasoning_chars=27303)
        return json.dumps(_valid_transcript(), ensure_ascii=False)

    client.chat_with_images = chat_with_images  # type: ignore[method-assign]

    out = T.transcribe_student(client, [Path("a.png")], "学生甲", tmp_path)
    data = json.loads(out.read_text(encoding="utf-8"))

    assert data["student"] == "学生甲"
    assert client.max_tokens == [8192, 16384]
