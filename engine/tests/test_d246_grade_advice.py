"""D246：转写失败时，PWA/CLI 必须显示可操作建议，而不是只抛底层错误。"""
from __future__ import annotations

import json
from pathlib import Path
from unittest import mock

from assist.grading.transcribe import transcribe_failure_advice


def test_reasoning_length_advice_is_actionable():
    advice = transcribe_failure_advice(
        "转录失败[学生甲]（重试5次）：LLM 返回空内容；"
        "finish_reason='length'；reasoning_content=27303 字"
    )
    assert advice["kind"] == "transcription_reasoning_length"
    text = advice["title"] + " " + " ".join(advice["tips"])
    assert "非推理" in text and "视觉模型" in text
    assert "max_tokens" in text
    assert "页数" in text


def test_empty_response_advice_is_actionable():
    advice = transcribe_failure_advice(
        "转录失败[学生甲]（重试5次）：LLM 返回空内容（HTTP 200，但 content 为空）"
    )
    assert advice["kind"] == "transcription_empty_response"
    assert any("视觉模型" in t for t in advice["tips"])


def test_cli_emits_structured_advice_marker(tmp_path: Path):
    """PWA 从 CLI job 输出解析 __GRADE_ADVICE__；终端同时打印可读建议。"""
    from click.testing import CliRunner

    from assist.cli import cli
    from assist.grading.flow import GradingInputError

    ws = tmp_path / "ws"
    (ws / "kb").mkdir(parents=True)
    tp = ws / "task.json"
    tp.write_text(json.dumps({"id": "t1", "grade": {"steps": ["transcribe"]}}),
                  encoding="utf-8")

    def _fake_run(*args, **kwargs):  # noqa: ANN002, ANN003
        raise GradingInputError(
            "转录有 1/1 名学生失败（学生甲）：RuntimeError: LLM 返回空内容；"
            "finish_reason='length'；reasoning_content=27303 字"
        )

    with mock.patch("assist.grading.flow.run_task", _fake_run):
        r = CliRunner().invoke(cli, ["grade", "--task", str(tp), "-w", str(ws)])

    assert r.exit_code != 0
    assert "【处理建议】" in r.output
    marker = [ln for ln in r.output.splitlines() if ln.startswith("__GRADE_ADVICE__")][-1]
    advice = json.loads(marker[len("__GRADE_ADVICE__"):])
    assert advice["kind"] == "transcription_reasoning_length"
    assert advice["tips"]
