"""D240：全班批阅任务可见性、409-busy 范围，以及草稿落盘失败提示。"""
from __future__ import annotations

from pathlib import Path

REPO = Path(__file__).resolve().parents[2]


def test_busy_response_exposes_running_scope_and_students():
    serve = (REPO / "engine/src/assist/serve.py").read_text(encoding="utf-8")
    assert "_GRADE_JOB_META" in serve
    assert "requested_students" in serve
    assert '"runningScope": _running_scope' in serve
    assert '"runningStudents": list(_meta.get("students") or [])' in serve


def test_draft_persist_failure_is_propagated_to_job_output():
    flow = (REPO / "engine/src/assist/grading/flow.py").read_text(encoding="utf-8")
    cli = (REPO / "engine/src/assist/cli.py").read_text(encoding="utf-8")
    assert 'summary_rec["draft_persist"]' in flow
    assert "__DRAFT_PERSIST__" in cli


def test_frontend_uses_same_poll_path_for_class_and_student_jobs():
    view = (REPO / "app/src/components/AiGradingPanel.vue").read_text(encoding="utf-8")
    client = (REPO / "app/src/lib/engineClient.ts").read_text(encoding="utf-8")
    assert "const res = await pollJob(start.jobId, jobName, '', pollScope)" in view
    assert "await refreshAfterGrade()" in view
    assert "本生批阅未启动" in view
    assert "runningScope" in client
    assert "runningScope" in view
