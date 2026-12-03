"""D86 §3/§4：批阅输入装配（"批阅任务清单" plan）。

把三个来源合成一份 plan（PWA/CLI 共享）：
1. **班级↔工作区映射**（`xxt.classmap`）→ class_dir；
2. **带 tag 名单**（`classes/<dir>/roster/*.xlsx`，`read_roster` 返回 tag）；
3. **作业包（按 tag）**：`<ws>/tasks/*.taskpad.json`（或 PWA 显式传入）→ 该 tag 的题目/参考答案；
4. **作答（批阅下载）**：`<xxt_home>/pages/review/<classId>/<workId>/students.json` + 图片。

plan 结构：
{
  "taskId": ..., "classDir": ..., "courseId":..., "classId":..., "workId":...,
  "mode": "optimized"|"brute", "questionsByTag": {"<tag>": [{no,content,solution}]},
  "students": [{name, number, tag, workAnswerId, images:[abs paths], questions:[...]}],
  "tags": [...], "generatedAt": ...
}
落盘：`classes/<dir>/grading/<taskId>/plan.json`。
"""
from __future__ import annotations

import json
import time
from pathlib import Path

from loguru import logger

ROSTER_EXTS = (".xlsx", ".xls")


def roster_file(ws, class_dir: str) -> "Path | None":
    """班级名单：优先 roster/roster.xlsx，其次 roster 目录里第一个 xlsx。"""
    base = Path(ws) / class_dir / "roster"
    if not base.is_dir():
        return None
    first = base / "roster.xlsx"
    if first.is_file():
        return first
    for f in sorted(base.iterdir()):
        if f.is_file() and f.suffix.lower() in ROSTER_EXTS and not f.name.startswith("~$"):
            return f
    return None


def students_with_tags(ws, class_dir: str, pack_id: str = "") -> list[dict]:
    """读班级名单；传 pack_id 时优先用该作业包快照覆盖 tag。

    D183：批阅 plan 的题目是按 tag 选的。审计采用/手动改 tag 只更新
    `roster-tags/<packId>.json`（D172 的权威快照），不会改 `roster.xlsx`。
    因此 plan 装配必须按 pack_id 读快照，否则仍会按旧 roster tag 选错作业纸。
    """
    from ..files.roster import read_roster
    fn = roster_file(ws, class_dir)
    if fn is None:
        return []
    out = []
    for s in read_roster(fn):
        out.append({"name": str(s.get("name") or ""), "number": str(s.get("number") or ""),
                    "tag": str(s.get("tag") or "")})
    rows = [s for s in out if s["name"]]
    pid = str(pack_id or "").strip()
    if not pid or not rows:
        return rows
    try:
        from . import snapshots as S
        snap = S.read_tags_snapshot(ws, class_dir, pid)
    except Exception:  # noqa: BLE001 —— 快照坏了不影响用 roster 起步
        return rows
    if not snap.get("ok"):
        return rows
    by_num: dict[str, str] = {}
    by_name: dict[str, str] = {}
    for s in (snap.get("students") or []):
        if not isinstance(s, dict):
            continue
        name = str(s.get("name") or "").strip()
        num = str(s.get("number") or "").strip()
        tag = str(s.get("tag") or "")
        if name:
            by_name[name] = tag
        if num:
            by_num[num] = tag
    for s in rows:
        num = str(s.get("number") or "").strip()
        name = str(s.get("name") or "").strip()
        if num and num in by_num:
            s["tag"] = by_num[num]
        elif name in by_name:
            s["tag"] = by_name[name]
    return rows


def _task_default_kb(task: dict) -> str:
    """D130-T0：任务包 item 未写 kb 时，取 items 里出现过的唯一 kb；否则 problems。"""
    kinds = sorted({str(it.get("kb")) for it in (task.get("items") or [])
                    if isinstance(it, dict) and it.get("kb")})
    return kinds[0] if len(kinds) == 1 else "problems"


def _questions_of(task: dict, ws=None) -> list[dict]:
    from ..paper.task import resolve_items
    from ..files.solutions import effective_solution
    from .rules import normalize_kind
    # 用 items（含 tag/id）直接取题目，避免依赖 kb 展开（无 kb 时也能出题面）
    out: list[dict] = []
    for it in (task.get("items") or []):
        if not isinstance(it, dict):
            continue
        qid = str(it.get("no") or it.get("id") or "")
        fallback = str(it.get("solution") or "")
        # D89-N3：有 ws 且有 qid → 实时读最新置顶版
        # D105：批阅 prompt 用**纯文本**（text_plain），避免 md+html/SVG 浪费 token
        # D110：带上 kb/chap，避免跨章同号取到别的章的答案
        eff = (effective_solution(ws, qid, fallback,
                                  kb=str(it.get("kb") or ""), chap=str(it.get("chap") or ""))
               if (ws and qid) else {})
        sol = str(eff.get("text_plain") or eff.get("text") or fallback)
        out.append({"no": str(it.get("no") or ""), "content": str(it.get("content") or ""),
                    "solution": sol,
                    "tag": str(it.get("tag") or task.get("target_tag") or ""),
                    # D127：题库已有「关联知识点」列（旧 2603 `related`），作为评阅时的知识点提示
                    "related": str(it.get("related") or ""),
                    # D130-T0：题目来源透传（与 flow.expand_items 同口径）。
                    # 任务包 item 缺 kb 时回落"任务包唯一 kb/或 problems"，与 expand_items 一致。
                    "kb": str(it.get("kb") or _task_default_kb(task)),
                    "kind": normalize_kind(str(it.get("kb") or _task_default_kb(task))),
                    "chap": str(it.get("chap") or "")})
    return out


def pads_by_tag(ws, explicit: "dict[str, dict] | None" = None,
                tasks_dir: "Path | None" = None) -> dict[str, dict]:
    """tag → {padId, questions[]}。explicit 优先（PWA 直接注入），否则扫 <ws>/tasks/*.taskpad.json。"""
    from ..paper.batch import pad_tag
    out: dict[str, dict] = {}
    if explicit:
        for tag, task in explicit.items():
            if isinstance(task, dict):
                out[str(tag)] = {"padId": str(task.get("id") or ""), "pad": task,
                                 "questions": _questions_of(task, ws)}
    root = Path(tasks_dir) if tasks_dir else (Path(ws) / "tasks")
    if root.is_dir():
        for f in sorted(root.glob("*.taskpad.json")):
            try:
                task = json.loads(f.read_text(encoding="utf-8"))
            except Exception:  # noqa: BLE001
                continue
            tag = pad_tag(task) or str(task.get("target_tag") or "")
            if tag and tag not in out:
                out[tag] = {"padId": str(task.get("id") or f.stem), "questions": _questions_of(task, ws)}
    return out


def review_dir_for(class_id: str, work_id: str) -> Path:
    from ..xxt import layout
    return layout.pages_dir() / "review" / str(class_id) / str(work_id)


def _answer_owner(fname: str, *, class_name: str = "",
                  work_name: str = "") -> "tuple[str | None, bool]":
    """作答图文件名 → (学生名, 是否精确匹配)。

    优先用 manifest 里的 `className/workName` 做**精确后缀匹配**，避免班级名/作业名
    里含 `_` 时通用正则把学生名截错（曾导致把合法图片误判为“别人的图”而全部丢弃）。
    通用正则只作兼容兜底；`strict=False` 时调用方**不得据此删图**，只能用于恢复候选。
    """
    import re as _re
    from ..xxt.review import sanitize_filename

    fn = str(fname or "")
    cls = sanitize_filename(class_name).strip() if class_name else ""
    work = sanitize_filename(work_name).strip() if work_name else ""
    if cls and work:
        pat = (r"^(?P<name>.+)_" + _re.escape(cls) + r"\+"
               + _re.escape(work) + r"_p\d+\.[A-Za-z0-9]+$")
        m = _re.match(pat, fn)
        if m:
            return str(m.group("name")).strip(), True
    got = _parse_filename_student(fn)
    return (str(got["name"]).strip(), False) if got else (None, False)


def read_review_students(class_id: str, work_id: str) -> tuple[Path, list[dict]]:
    """读批阅下载清单：返回 (目录, [{name, workAnswerId, status, images:[abs], score}])。

    D234：`status` 是平台提交状态（如“已交/待批阅/补交”），必须原样保留到 plan；
    后续评阅由 Python 按它判断是否补交扣分，AI 不参与该判断。

    D239：manifest 的 `images[]` 也可能被旧版本/并发下载写串。作答图文件名是
    `{学生}_{班级}+{作业}_pNN.ext`（确定性生成），所以这里按文件名 owner 做
    **一致性过滤**：
      - manifest 里归属错误的学生图片 → 丢弃；
      - 某生 manifest 图片全部失效、但目录里确实有该生命名图片 → 按文件名恢复；
      - 非规范旧文件名/人工文件仍按 manifest 保留，不误删。
    这样 AI plan 不会把 A 的图装进 B。
    """
    d = review_dir_for(class_id, work_id)
    man = d / "students.json"
    if not man.is_file():
        return d, []
    try:
        data = json.loads(man.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return d, []
    students = data.get("students") if isinstance(data, dict) else None
    cls_name = str((data or {}).get("className") or "") if isinstance(data, dict) else ""
    work_name = str((data or {}).get("workName") or "") if isinstance(data, dict) else ""
    # 目录中实际存在的作答图，按文件名 owner 分组（排除评语图）。
    by_owner: dict[str, list[str]] = {}
    if d.is_dir():
        for f in sorted(d.iterdir()):
            if not f.is_file() or "_comment" in f.name:
                continue
            owner, strict = _answer_owner(f.name, class_name=cls_name,
                                           work_name=work_name)
            # 只有精确 owner 才用于“按目录恢复”；通用兜底解析不参与恢复，避免误配。
            if owner and (strict or not (cls_name and work_name)):
                by_owner.setdefault(owner, []).append(str(f))
    out: list[dict] = []
    dropped = 0
    restored = 0
    for s in (students or []):
        if not isinstance(s, dict) or not s.get("name"):
            continue
        nm = str(s["name"]).strip()
        manifest_imgs: list[str] = []
        for name in (s.get("images") or []):
            p = d / str(name)
            if not p.is_file():
                continue
            owner, strict = _answer_owner(str(name), class_name=cls_name,
                                           work_name=work_name)
            # 只有**精确后缀解析且明确不属于本生**才丢弃；旧名/通用兜底解析保留，
            # 避免因命名规则边界把合法作答图全部误删。
            if strict and owner is not None and owner != nm:
                dropped += 1
                continue
            manifest_imgs.append(str(p))
        imgs = manifest_imgs
        if not imgs and by_owner.get(nm):
            # manifest 该生完全失效时，用确定性文件名恢复他真正拥有的图片。
            imgs = list(by_owner[nm])
            restored += 1
        out.append({"name": nm, "workAnswerId": str(s.get("workAnswerId") or ""),
                    "status": str(s.get("status") or "").strip(),
                    "images": imgs, "score": s.get("score") or ""})
    if dropped or restored:
        logger.warning(f"[review] 图片归属自愈：丢弃写串引用 {dropped} 张，"
                       f"按文件名恢复 {restored} 名学生的图片")
    return d, out


def _norm_tag(t: str) -> str:
    """D127：tag 归一（与 paper.pack 同口径：去空白/全角转半角/小写）。"""
    from ..paper.pack import _norm_tag as _n
    return _n(t)


def build_plan(ws, *, task_id: str, class_dir: str, class_id: str = "", work_id: str = "",
               mode: str = "optimized", tags: "list[str] | None" = None,
               explicit_pads: "dict[str, dict] | None" = None,
               tasks_dir: "Path | None" = None,
               review_students: "list[dict] | None" = None,
               pack: "dict | None" = None,
               fallback_pad_id: str = "") -> dict:
    """合成批阅任务清单（students 按 tag 关联题目；tags 过滤）。

    D127：传入 `pack` 时，题目**只从该作业包内按 tag 取**（唯一真源）；
    取不到就留空并由下游明确报错，**不再回退到全库作业纸**（防跨批次串题）。
    """
    pack_ctx = None
    if pack is not None:
        from ..paper import pack as _pack
        pack_ctx = _pack.pack_context(
            ws, pack,
            explicit_pads=[p for p in (explicit_pads or {}).values() if isinstance(p, dict)])
        tag_pads = {}
        for nt, e in (pack_ctx.get("by_tag") or {}).items():
            tag_pads[e["tag"]] = {"padId": e["padId"], "pad": e["pad"],
                                  "questions": _questions_of(e["pad"], ws)}
        tag_pads_norm = {nt: {"padId": e["padId"], "pad": e["pad"],
                              "questions": _questions_of(e["pad"], ws)}
                         for nt, e in (pack_ctx.get("by_tag") or {}).items()}
    else:
        tag_pads = pads_by_tag(ws, explicit_pads, tasks_dir)
        tag_pads_norm = {_norm_tag(k): v for k, v in tag_pads.items()}

    def _pad_for(tag: str):
        """按 tag（归一）取 {padId, questions}；包模式支持显式兜底作业纸。

        D178：精确匹配失败后按**等价 tag**再试一次（copyonly≈copy 等）。
        此前学生 tag=copyonly、作业纸 target_tag=copy 时直接判"无题目"→ 评阅被跳过，
        教师看到的是"点了批阅，没有分数也没有批语"。
        """
        hit = tag_pads_norm.get(_norm_tag(tag)) if tag else None
        if hit:
            return hit
        if tag:
            from ..paper.pack import _alias_tag
            want = _alias_tag(_norm_tag(tag))
            for k, v in tag_pads_norm.items():
                if _alias_tag(k) == want:
                    return v
        fb = str(fallback_pad_id or "").strip()
        if fb and pack_ctx is not None:
            from ..paper import pack as _pack
            e = _pack.pick_pad_for_tag(pack_ctx, "", fallback_pad_id=fb)
            if e:
                return {"padId": e["padId"], "questions": _questions_of(e["pad"], ws)}
        return {}
    # D183：作业包模式下，学生 tag 以 roster-tags/<packId>.json 快照为权威；
    # 审计采用/手动改 tag 后重批会按新 tag 选作业纸与题目。
    snapshot_id = str((pack or {}).get("id") or task_id or "").strip()
    roster = students_with_tags(ws, class_dir, pack_id=snapshot_id)
    _, rev = (Path(""), []) if review_students is not None else read_review_students(class_id, work_id)
    review = review_students if review_students is not None else rev
    by_name = {r["name"]: r for r in review}

    want = {str(t) for t in (tags or []) if str(t).strip()}
    students: list[dict] = []
    for s in roster:
        tag = s.get("tag") or ""
        if want and tag not in want:
            continue
        r = by_name.get(s["name"]) or {}
        _p = _pad_for(tag)
        _status = str(r.get("status") or "").strip()
        try:
            from .evaluate import is_late_submission
            _late = is_late_submission(_status)
        except Exception:  # noqa: BLE001 —— 状态判断失败不阻断 plan 装配
            _late = False
        students.append({
            "name": s["name"], "number": s.get("number") or "", "tag": tag,
            "workAnswerId": r.get("workAnswerId") or "",
            # D234：保留平台提交状态；lateSubmission 仅供审计/UI 展示，权威判定仍在算分端
            "submissionStatus": _status,
            "lateSubmission": _late,
            "images": list(r.get("images") or []),
            "questions": list(_p.get("questions") or []),
            "padId": _p.get("padId") or "",
        })
    # 批阅下载里有、但名单里没有的学生（补进来，tag 空）
    for r in review:
        if not any(x["name"] == r["name"] for x in students):
            if want:
                continue
            _status = str(r.get("status") or "").strip()
            try:
                from .evaluate import is_late_submission
                _late = is_late_submission(_status)
            except Exception:  # noqa: BLE001
                _late = False
            students.append({"name": r["name"], "number": "", "tag": "",
                             "workAnswerId": r.get("workAnswerId") or "",
                             "submissionStatus": _status,
                             "lateSubmission": _late,
                             "images": list(r.get("images") or []), "questions": [], "padId": ""})
    # D216：把“展开后的作业纸题目（含每题 kb）”写进 plan，供批阅前置对齐复用。
    # 注意：taskpad.items 只有 {kb, chap, ids}，题干必须经 papers_from_taskpads 展开。
    papers: list = []
    try:
        from . import tag_audit as _ta
        _pads = [v.get("pad") for v in (tag_pads or {}).values() if isinstance(v, dict)]
        _pads = [x for x in _pads if isinstance(x, dict)]
        if _pads:
            papers = _ta.papers_from_taskpads(ws, _pads)
    except Exception:  # noqa: BLE001 —— 对齐数据缺失不影响批阅
        papers = []
    return {
        "taskId": str(task_id), "packId": str((pack or {}).get("id") or ""),
        "classDir": str(class_dir),
        "courseId": str(class_id), "classId": str(class_id), "workId": str(work_id),
        "mode": "brute" if str(mode).startswith("brute") else "optimized",
        "tags": sorted({s["tag"] for s in students if s["tag"]}),
        "questionsByTag": {t: v["questions"] for t, v in tag_pads.items()},
        "students": students,
        "papers": papers,
        "generatedAt": time.strftime("%Y-%m-%d %H:%M:%S"),
    }


def papers_for_plan(ws=None, plan: "dict | None" = None) -> list:
    """D216：从 plan 兜底重建“作业纸题目（含 kb）”。

    plan 里没有 `papers` 时（旧 plan / 旧客户端），用 `questionsByTag` 还原。
    题干可能为空（旧数据），此时对齐会判 unknown —— 属预期（沿用现状评阅）。
    """
    plan = plan or {}
    out: list = []
    qbt = plan.get("questionsByTag") or {}
    pad_by_tag: dict = {}
    for st in (plan.get("students") or []):
        t = str(st.get("tag") or "")
        if t and st.get("padId"):
            pad_by_tag.setdefault(t, str(st.get("padId")))
    for tag, questions in qbt.items():
        qs = []
        for i, q in enumerate(questions or [], start=1):
            if not isinstance(q, dict):
                continue
            qs.append({"no": str(q.get("no") or i), "qid": str(q.get("id") or ""),
                       "stem": str(q.get("content") or ""),
                       "kb": str(q.get("kb") or q.get("kind") or "")})
        if qs:
            out.append({"padId": pad_by_tag.get(str(tag), ""), "tag": str(tag),
                        "questions": qs})
    return out


def plan_path(ws, class_dir: str, task_id: str) -> Path:
    return Path(ws) / class_dir / "grading" / str(task_id) / "plan.json"


def save_plan(ws, class_dir: str, plan: dict) -> Path:
    p = plan_path(ws, class_dir, plan.get("taskId") or "task")
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(plan, ensure_ascii=False, indent=1), encoding="utf-8")
    return p


def load_plan(ws, task_id: str, class_dir: str = "") -> "dict | None":
    if class_dir:
        p = plan_path(ws, class_dir, task_id)
        return json.loads(p.read_text(encoding="utf-8")) if p.is_file() else None
    base = Path(ws)
    for f in base.glob("classes/*/grading/*/plan.json"):
        if f.parent.name == str(task_id):
            try:
                return json.loads(f.read_text(encoding="utf-8"))
            except Exception:  # noqa: BLE001
                continue
    return None


def plan_summary(plan: dict) -> dict:
    students = plan.get("students") or []
    no_img = [s["name"] for s in students if not s.get("images")]
    no_q = [s["name"] for s in students if not s.get("questions")]
    return {"taskId": plan.get("taskId"), "classDir": plan.get("classDir"),
            "mode": plan.get("mode"), "tags": plan.get("tags") or [],
            "students": len(students), "withImages": len(students) - len(no_img),
            "noImages": no_img, "noQuestions": no_q}


# ---------------- D172-T10：提交名单的姓名交叉校验 ----------------

def _parse_filename_student(fn: str) -> "dict | None":
    """从作答图片文件名反解学生名/班级/作业/页码。

    文件名由 `xxt.review.image_filename()` **确定性生成**：
        `{学生名}_{班级}+{作业}_p{页码}.{ext}`
    所以这是**可逆**的——但只作为**交叉校验**证据，权威来源仍是 `students.json`。
    """
    import re as _re
    # name 用贪婪匹配：学生名里可能含 `_`；class/work 段再由 `+` 和 `_pNN` 锚定。
    m = _re.match(r"^(?P<name>.+)_(?P<cls>.+?)\+(?P<work>.+)_p(?P<page>\d+)\.[A-Za-z0-9]+$",
                  str(fn or ""))
    if not m:
        return None
    return {"name": m.group("name"), "className": m.group("cls"),
            "workName": m.group("work"), "page": int(m.group("page"))}


def verify_review_names(class_id: str, work_id: str) -> dict:
    """交叉校验：`students.json` 的姓名集合 vs 文件名反解出的姓名集合。

    教师疑问（docs/117-D172 §7.2）：“图片是本代码生成的，解析应是逆过程，名单应该能确定”。
    **结论**：名单权威来源是 `students.json`（页面提取），文件名只作**一致性校验**。
    本函数只在两者不一致时报告，**不改任何东西**。

    返回：
        {"ok", "dir", "students": n, "images": n,
         "onlyInManifest": [姓名...],   # students.json 有、但没有任何图片归属他
         "onlyInFilenames": [姓名...],  # 文件名里有、但名单里没有
         "unparsable": [文件名...],     # 不符合命名规则（老数据/人工改动）
         "missingImages": [姓名...]}    # 名单里但目录中找不到图
    """
    d, students = read_review_students(class_id, work_id)
    names = {str(s.get("name")) for s in students}
    from_fns: set[str] = set()
    unparsable: list[str] = []
    img_files: list[str] = []
    if d.is_dir():
        from ..xxt.review import IMAGE_EXTS, comment_image_filename  # noqa: F401
        for f in sorted(d.iterdir()):
            if not f.is_file() or f.suffix.lower() not in IMAGE_EXTS:
                continue
            if f.name.startswith("comment_") or "_comment" in f.name:
                continue        # 批语图不是学生作答图
            img_files.append(f.name)
            got = _parse_filename_student(f.name)
            if got is None:
                unparsable.append(f.name)
            else:
                from_fns.add(got["name"])
    # D239：跨学生交叉污染检查。文件名由本程序确定性生成，可直接验证归属；
    # 另外用内容哈希抓“文件名不同但图片内容相同”的异常（AI 转写绝不能用错图）。
    import hashlib
    misassigned: list[dict] = []
    path_owner: dict[str, list[str]] = {}
    hash_owner: dict[str, list[str]] = {}
    for s in students:
        nm = str(s.get("name") or "").strip()
        for raw in (s.get("images") or []):
            fn = str(raw)
            path_owner.setdefault(fn, []).append(nm)
            got = _parse_filename_student(fn)
            if got and got["name"].strip() != nm:
                misassigned.append({"student": nm, "image": fn,
                                    "filenameOwner": got["name"].strip()})
            fp = d / fn
            if fp.is_file():
                try:
                    h = hashlib.sha256(fp.read_bytes()).hexdigest()
                except Exception:  # noqa: BLE001
                    continue
                hash_owner.setdefault(h, []).append(nm)
    duplicate_paths = [{"image": fn, "students": sorted(set(v))}
                       for fn, v in path_owner.items() if len(set(v)) > 1]
    duplicate_hashes = [{"sha256": h, "students": sorted(set(v))}
                        for h, v in hash_owner.items() if len(set(v)) > 1]
    wa_owner: dict[str, list[str]] = {}
    for s in students:
        wa = str(s.get("workAnswerId") or "").strip()
        if wa:
            wa_owner.setdefault(wa, []).append(str(s.get("name") or "").strip())
    duplicate_work_answer_ids = [{"workAnswerId": wa, "students": sorted(set(v))}
                                 for wa, v in wa_owner.items() if len(set(v)) > 1]
    return {
        "ok": True,
        "dir": str(d),
        "students": len(names),
        "images": len(img_files),
        "onlyInManifest": sorted(names - from_fns),
        "onlyInFilenames": sorted(from_fns - names),
        "unparsable": unparsable,
        "missingImages": sorted(s["name"] for s in students if not s.get("images")),
        "misassigned": misassigned,
        "duplicateImagePaths": duplicate_paths,
        "duplicateImageContents": duplicate_hashes,
        "duplicateWorkAnswerIds": duplicate_work_answer_ids,
        "crossStudentConflict": bool(misassigned or duplicate_paths
                                     or duplicate_hashes or duplicate_work_answer_ids),
    }
