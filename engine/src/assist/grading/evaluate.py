"""evaluate.py — 文本评阅：转录 Markdown → 结构化发现 → Python 算分。

迁移自 _legacy/2601playwright/src/llm/evaluator.py：
- ANALYSIS_PROMPT 原样迁移（苏格拉底式、不直接给答案、"只发现不算分"）；
- 标签差异化指令逐段迁移（copy/copySp/copyOnly 只查完整性 等）；
- score_from_analysis / build_feedback_md 函数级搬运；
- 合并升级（本阶段核心收益点）：可绑定作业纸题目 —— 任务包展开的 items
  （每题 content/solution/tag）一并进入 prompt；同时把旧版
  "question_match 检查"升级为明确的 verdict: "suspected-substitution"
  （顶替嫌疑：学生转录内容与任务包题目无关）。
"""

from __future__ import annotations

import json
import re
import time
from pathlib import Path

from loguru import logger

from .llm import LLMAPIError, LLMClient
from .transcribe import _JSON_ONLY_SUFFIX, parse_llm_json

# ---- D158：批阅 system prompt（专业评阅规范） ----
# 此前是旧项目迁移的简化版（只有"逐题分析、输出 JSON"），导致评阅结果信息量很低：
# 模型倾向写"思路清晰/有计算错误"这类空话。现改为**评阅规范**：
# 强制引用原文证据、说明物理依据、给出可追问的问题。
ANALYSIS_PROMPT = """这是大学物理作业评阅，内容完全学术。你是这门课的**资深评阅教师**，
负责逐题判断学生作答的物理正确性与完整性。你**只负责发现问题，不负责算分**（分数由系统按规则计算）。

【评阅铁律（违反即为无效评阅）】
1. **必须引用原文**：每条 errors 的 `evidence` 必须是学生作答中的**逐字片段**
   （公式原样、文字原样）。找不到原文就**不要报这条错**。
2. **必须说明物理依据**：每条 errors 的 `why` 要指出对应的物理原理/定律/公式，
   （如"动量守恒要求合外力为零，本题有摩擦力做功，系统动量不守恒"），
   不能只写"计算错误""思路不对"。
3. **宁缺毋滥**：不确定的判定标 `confidence: "low"`，系统会提示而不是扣分。
   不要为了凑数编造错误。
4. **具体到步骤**：`step` 指出在推导的第几步/哪一问出问题（如"第2步，代入速度时漏了负号"）。
5. **启发而非给答案**：`guidance` 用**苏格拉底式追问**引导学生自己发现，
   禁止直接写出正确结果。

【逐题评阅视角（按题目类型套用）】
- **计算/推导题**：①物理模型是否正确（受力分析/守恒条件是否成立）；
  ②方程是否守恒律/定律的正确表达；③量纲与单位；④有效数字与符号约定；
  ⑤结论是否与所问一致。
- **问答题**：逐条核对参考答案中的要点是否答到（`key_points`），
  学生答到的要在 `evidence` 引用原句。
- **抄写题**：只看是否抄全（题目/过程/示意图），**不评价对错**。
- **辨析/创新题**：看概念区分/独立思考，**逻辑瑕疵不扣分**但要给追问。
- **翻译题**：只看基本完成度（是否翻译了、是否回答了题目所问、字数是否达标）；
  **不逐词比对译文准确性**（翻译无唯一标准答案，转录也会失真），
  术语/修辞问题只写进 `guidance` 的启发式提问。
- **总结题**：看是否覆盖主要概念/定理/定律、定义或公式（题目中的“/”表示“或”，
  定义文字与公式不要求同时出现；有些定义直接用公式表达即可）、概念之间的关系
  （如 xx 求导/积分可得到 xxx），以及是否按题目要求画出示意图。
  **不要求列全**所有概念、定理或定律；课程内容本身没有定理/定律时不要因此判错。
  该题型适当放宽尺度，重点看是否形成有内容的课堂归纳。

【示意图（只在题目要求画图时才判定）】
- 先看**该题题干是否要求画图**、以及**该题题型**是否需要示意图
  （通常只有计算/推导题、问答题、总结题可能要求；**翻译题、抄写题、辨析题、
  创新题通常不要求画图**）。
- 题目没要求画图 → `has_diagram` 一律填 `true`（表示"不适用/不扣分"），
  **不要**因为学生没画图而报错，也不要在 `errors` 里提"缺示意图"。
- 题目要求画图且学生画了 → `has_diagram=true`，若方向/坐标轴/标注与结论不符，
  才在 `errors` 中指出（这类问题往往比算错更关键）。
- 题目要求画图但学生没画 → `has_diagram=false`。

【完整性与签名的判定】
- `reasoning.status`：`"ok"` 思路完整；`"brief"` 关键步骤缺失（如只写结果不写过程）。
- `has_signature`：是否有学生签名。

【输出格式（严格 JSON，不要输出其他内容）】
```json
{
  "question_match": {"status": true, "note": "题目匹配正常"},
  "questions": [
    {
      "id": 1,
      "reasoning": {"status": "ok", "note": "先说清物理模型，再用动量守恒列式，最后代入求解"},
      "correct_points": ["正确判断了系统合外力为零", "方程列式正确"],
      "errors": [
        {
          "step": "第2步",
          "description": "代入速度时漏了负号，导致末速度方向相反",
          "evidence": "v = 4.0 m/s（原文）",
          "why": "碰后小球反弹，速度应与初速度反向，符号约定需一致",
          "guidance": "碰后小球是沿原方向还是反方向运动？你的符号和这个方向一致吗？",
          "confidence": "high"
        }
      ],
      "has_diagram": true
    }
  ],
  "has_signature": true,
  "summary": "整体评价（2-3 句，说清这份作业的主要问题在哪一块知识）",
  "guidance": "给学生 2-3 个启发性问题，引导他自己发现错误",
  "strengths": ["具体优点，要能对应到某题某步"],
  "weaknesses": ["具体不足，要能对应到某题某步"]
}
```

【字段说明】
- `correct_points`：**必须给出学生做对的地方**（至少 1 条，除非该题完全空白）——
  这是学生最需要的正向反馈；写具体，不要写"整体不错"。
- `errors[].confidence`：`high` / `medium` / `low`。
- `errors[].deduct`：**不需要填**（分数由系统按规则算，模型自报会被忽略）。
- `question_match.status=false` 表示学生作答与给定题目无关（答非所问/顶替作业），
  此时 `questions` 可为空列表，`note` 中说明判断依据（需引用原文片段）。

【质量自查（输出前逐条过一遍）】
- 每道题是否至少给了 `correct_points` 或 `errors` 之一？（都没有 = 这条评阅没价值）
- 每条 errors 是否都有 `evidence` 逐字引用？
- `why` 是否写了物理原理，而不是"算错了"？
- `guidance` 是否是在**问**，而不是在**答**？"""

# ---- 标签差异化指令：逐段迁移自 evaluator.evaluate_markdown ----
_TAG_INSTRUCTIONS = {
    ("copy", "copyonly", "copysp", "punish"): (  # punish（期末补作业）沿用"完整性自查"规则并放宽

        "[学生标签: 抄写题] 该作业包含抄写类题目。请结合题干要求逐题评阅：\n"
        "- 抄写类题目 → 根据题干要求检查抄写是否完整（题干要求抄什么，就检查什么是否抄全），"
        "不评价公式推导、计算正确性、逻辑推理、小数点精度等\n"
        "- 其他题目 → 按标准方式评阅（推理思路、计算过程、示意图等）\n"
        "注意：有些题目要求抄写的是课本原文（如公式、定理、表格等），请根据题干描述检查对应内容"
        "是否完整抄写，不要因为学生抄写的是原文而非例题而误判为不完整。"),
    ("summary",): "[本题为总结题] 评价是否覆盖主要概念/定理/定律、定义或公式（“/”表示或，二者其一即可）、"
                   "概念之间的关系（如求导/积分关系）与示意图；不要求列全，不因课程无定理/定律而判错，"
                   "对计算细节适当放宽要求。",
    ("translation",): "[本题为翻译题] 只看基本完成度：是否真的翻译了、是否回答了题目所问、"
                      "字数是否达到题目要求。**不要**逐词比对译文准确性，"
                      "术语/修辞问题只在 guidance 给启发式提问，不扣分。",
    ("innovation",): "[本题为创新题] 请评价创意和独立思考，对格式适当放宽。",
    ("distinguish",): "[本题为辨析题] 请检查概念区分是否清晰、论证是否合理。",
}


def tag_instruction(tag: str) -> str:
    """按分层标签返回评阅侧重指令（迁移自 evaluator.evaluate_markdown）。"""
    lower = (tag or "").lower()
    for keys, ins in _TAG_INSTRUCTIONS.items():
        if lower in keys:
            return ins
    return ""


def _kinds_of(items: list[dict]) -> list[str]:
    """本题作业涉及的 kind（保序去重）。D177：委托 prompts.kinds_of_items（唯一口径）。"""
    from .prompts import kinds_of_items
    return kinds_of_items(items)


# ---- D179：模型输出字段类型归一化（防止数组/字典等漂移导致下游崩溃） ----

def _as_text(value) -> str:
    """把任意值转成可读字符串；列表保留全部元素，dict 用紧凑 JSON 兜底。"""
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        parts = [_as_text(v) for v in value]
        return "；".join(p for p in parts if p)
    if isinstance(value, dict):
        try:
            return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
        except Exception:  # noqa: BLE001
            return str(value)
    return str(value)


def _to_str(value, default: str = "", path: str = "") -> "tuple[str, str]":
    """标量字段必须变成 str；返回 (值, fix_label)。

    缺失字段（None）默认空字符串，但不记 fix（只记录真正的类型漂移）。
    """
    if isinstance(value, str):
        return value, ""
    if value is None:
        return default, ""
    return _as_text(value), f"{path}: {type(value).__name__}→str"


def _to_str_list(value, path: str = "") -> "tuple[list[str], str]":
    """列表字段必须变成 list[str]；返回 (列表, fix_label)。"""
    if value is None:
        return [], ""
    if isinstance(value, str):
        return ([value.strip()] if value.strip() else []), f"{path}: str→list[str]"
    if isinstance(value, list):
        out: list[str] = []
        has_non_str = False
        for item in value:
            if isinstance(item, str):
                if item.strip():
                    out.append(item)
            elif isinstance(item, dict):
                has_non_str = True
                out.append(json.dumps(item, ensure_ascii=False, separators=(",", ":")))
            elif item is not None:
                has_non_str = True
                s = str(item).strip()
                if s:
                    out.append(s)
        return out, (f"{path}: list[mixed]→list[str]" if has_non_str else "")
    if isinstance(value, dict):
        return ([json.dumps(value, ensure_ascii=False, separators=(",", ":"))],
                f"{path}: dict→list[str]")
    return [str(value).strip()], f"{path}: {type(value).__name__}→list[str]"


def _normalize_error(e: dict, qidx: int, eidx: int, fixes: list[str]) -> dict:
    """归一化 errors[] 元素内所有标量/列表字段。"""
    out = dict(e)
    for key in ("step", "description", "evidence", "why", "guidance"):
        val, fix = _to_str(out.get(key), path=f"questions[{qidx}].errors[{eidx}].{key}")
        if fix:
            fixes.append(fix)
        out[key] = val
    out["knowledge"], fix = _to_str_list(
        out.get("knowledge"), path=f"questions[{qidx}].errors[{eidx}].knowledge")
    if fix:
        fixes.append(fix)
    return out


def _normalize_question(q: dict, idx: int, fixes: list[str]) -> dict:
    """归一化 questions[] 元素内所有字段。"""
    out = dict(q)
    # reasoning.note
    reasoning = out.get("reasoning")
    if isinstance(reasoning, dict):
        new_rn = dict(reasoning)
        new_rn["note"], fix = _to_str(
            new_rn.get("note"), path=f"questions[{idx}].reasoning.note")
        if fix:
            fixes.append(fix)
        out["reasoning"] = new_rn
    elif reasoning is not None:
        out["reasoning"] = {"note": _as_text(reasoning)}
        fixes.append(f"questions[{idx}].reasoning: non-dict→dict")
    # correct_points / knowledge_missing
    for key in ("correct_points", "knowledge_missing"):
        out[key], fix = _to_str_list(
            out.get(key), path=f"questions[{idx}].{key}")
        if fix:
            fixes.append(fix)
    # errors：过滤非 dict 元素并归一化
    errors = out.get("errors")
    if errors is None:
        errors = []
    elif not isinstance(errors, list):
        errors = []
        fixes.append(f"questions[{idx}].errors: non-list→list")
    else:
        cleaned: list[dict] = []
        for eidx, e in enumerate(errors):
            if not isinstance(e, dict):
                fixes.append(f"questions[{idx}].errors[{eidx}]: non-dict filtered")
                continue
            cleaned.append(_normalize_error(e, idx, eidx, fixes))
        errors = cleaned
    out["errors"] = errors
    return out


def _normalize_analysis_shape(analysis: dict) -> "tuple[dict, list[str]]":
    """D179：唯一结果类型归一化函数。

    - 顶层非 dict 降级为空结果；
    - 标量字段 → str，列表字段 → list[str]；
    - questions / errors 过滤非 dict 元素；
    - 数组转字符串不丢内容；dict 等复杂值用紧凑 JSON 兜底；
    - 返回 (normalized, fixes)，fixes 只含字段路径和修正类型。
    """
    if not isinstance(analysis, dict):
        return {"analysis_shape_fixes": ["root: non-dict→empty dict"]}, ["root: non-dict→empty dict"]

    fixes: list[str] = []
    out = dict(analysis)

    # 顶层标量
    for key in ("guidance", "summary"):
        out[key], fix = _to_str(
            out.get(key), default="", path=key)
        if fix:
            fixes.append(fix)

    # question_match 标量
    qm = out.get("question_match")
    if isinstance(qm, dict):
        new_qm = dict(qm)
        for sub in ("note", "evidence", "reason"):
            new_qm[sub], fix = _to_str(
                new_qm.get(sub), path=f"question_match.{sub}")
            if fix:
                fixes.append(fix)
        out["question_match"] = new_qm
    elif qm is not None:
        out["question_match"] = {"note": _as_text(qm), "status": True}
        fixes.append("question_match: non-dict→dict")

    # 顶层列表字段
    for key in ("strengths", "weaknesses"):
        out[key], fix = _to_str_list(out.get(key), path=key)
        if fix:
            fixes.append(fix)

    # questions：过滤非 dict 元素并逐题归一化
    questions = out.get("questions")
    if questions is None:
        questions = []
    elif not isinstance(questions, list):
        questions = []
        fixes.append("questions: non-list→list")
    else:
        cleaned: list[dict] = []
        for idx, q in enumerate(questions):
            if not isinstance(q, dict):
                fixes.append(f"questions[{idx}]: non-dict filtered")
                continue
            cleaned.append(_normalize_question(q, idx, fixes))
        questions = cleaned
    out["questions"] = questions

    if fixes:
        out["analysis_shape_fixes"] = fixes
    return out, fixes


def build_user_prompt(items: list[dict], markdown_text: str, student: str = "",
                      ws=None, align: "dict | None" = None) -> str:
    """构造绑定题目的评阅 prompt（生产主路径）。

    D177：**实现已合并到 `prompts.build_grade_prompt`** —— 此前这里与
    `prompts.build_evaluate_prompt`（llm_batch 用）是两份各自演进的实现，
    题型标注/先判题目/严谨性要求容易漂移（D176 就因此出过问题）。
    本函数只保留原签名做兼容，内部委托给唯一实现。

    items: [{序号, content, solution?, tag, kind?, kb?, related?, chap?, feature?}]
    ws: workspace（读 grading-rules.json 的规则摘要与受控词表）；None=内置默认规则。
    """
    from .prompts import build_grade_prompt
    return build_grade_prompt(items, markdown_text, student=student, ws=ws, align=align)


def _format_json_parse_error(e: json.JSONDecodeError) -> str:
    """生成可读、脱敏的 JSON 解析失败信息（不含学生原文）。"""
    loc = (f"line {e.lineno} column {e.colno}"
           if e.lineno is not None and e.colno is not None
           else f"position {e.pos}")
    return (f"评阅JSON解析失败（{e.msg}，{loc}）；"
            f"本地修复与模型重试均已耗尽，请检查模型输出或重新触发评阅")


def _append_json_only_instruction(user_prompt: str) -> str:
    """在 user_prompt 末尾追加"只返回合法 JSON"指令（去重）。"""
    if _JSON_ONLY_SUFFIX in user_prompt:
        return user_prompt
    return user_prompt + _JSON_ONLY_SUFFIX


def analyze(client: LLMClient, user_prompt: str, model: str | None = None,
            # D158：批阅要求更详细（correct_points/why/evidence），
            # 8192 容易截断；提到 12288（截断时仍会翻倍重试）。
            max_tokens: int = 12288, *, strict_schema: bool = True,
            ws=None) -> dict:
    """调用 LLM 得到结构化分析 JSON。

    D98-B5：优先用 `json_schema`（严格结构，含 evidence/confidence）；
    provider 不支持 schema 时**自动回退** `json_object`（并记 warning）。
    截断时 max_tokens 翻倍重试（迁移自 evaluator.evaluate_markdown）。

    D185：非截断型 JSON 错误先走增强本地修复，仍失败则有限次要求模型重试，
    最终失败时给出可读错误（不泄露学生原文）。
    """
    from .prompts import EVALUATION_SCHEMA
    # D151：批阅 system prompt 可用模板覆盖（不选模板 = 用内置 ANALYSIS_PROMPT）
    sys_prompt = ANALYSIS_PROMPT
    if ws is not None:
        try:
            from ..files.prompts import system_prompt as _sp
            sys_prompt = _sp(ws, "evaluate", ANALYSIS_PROMPT)
        except Exception:  # noqa: BLE001 —— 模板读取失败不影响批阅
            sys_prompt = ANALYSIS_PROMPT
    _mt = max_tokens
    use_schema = strict_schema
    json_retry_count = 0
    MAX_JSON_RETRIES = 2
    for attempt in range(6):
        rf = EVALUATION_SCHEMA if use_schema else {"type": "json_object"}
        try:
            raw = client.chat(system_prompt=sys_prompt, user_text=user_prompt,
                              model=model, temperature=0.2, response_format=rf,
                              max_tokens=_mt, step="evaluation")
            repairs: list[str] = []
            try:
                data = parse_llm_json(raw, repairs_out=repairs)
            except json.JSONDecodeError as e:
                # 截断类：沿用 max_tokens 翻倍逻辑
                if "Unterminated string" in str(e) and _mt < 262144:
                    _mt = min(_mt * 2, 262144)
                    logger.warning(f"评阅JSON截断，max_tokens 翻倍至 {_mt} 重试")
                    time.sleep(1)
                    continue
                # 非截断：有限次模型重试
                if json_retry_count < MAX_JSON_RETRIES:
                    json_retry_count += 1
                    logger.warning(f"评阅JSON解析失败，第 {json_retry_count}/{MAX_JSON_RETRIES} 次要求模型重试")
                    user_prompt = _append_json_only_instruction(user_prompt)
                    time.sleep(1)
                    continue
                raise RuntimeError(_format_json_parse_error(e)) from e
            if repairs:
                logger.warning(f"评阅JSON已本地修复: {repairs}")
                data["_parse_repairs"] = repairs
            return data
        except LLMAPIError as e:
            # 部分 provider 不支持 json_schema（400/参数错误）→ 回退 json_object 再试一次
            msg = str(e)
            if use_schema and ("schema" in msg.lower() or "response_format" in msg.lower()
                               or "400" in msg):
                logger.warning("provider 不支持 json_schema，回退 json_object 重试")
                use_schema = False
                continue
            raise
    raise RuntimeError("评阅JSON解析失败: 翻倍重试耗尽")


# ---- 算分：D130 按题目来源分派（errorCount / missingPoints / checklist / lengthBased /
#      topicMatch / translation） ----
def _counted_errors(q: dict, g: dict) -> tuple[list[dict], int]:
    """过滤低置信度错误（默认不计分，D98-B5）；返回 (计入的错误, 低置信度条数)。"""
    errors = [e for e in (q.get("errors") or []) if isinstance(e, dict)]
    if g.get("countLowConfidence"):
        return errors, 0
    counted = [e for e in errors if str(e.get("confidence") or "high").lower() != "low"]
    return counted, len(errors) - len(counted)


def _q_kind(q: dict) -> str:
    from .rules import normalize_kind
    return normalize_kind(q.get("kind") or q.get("kb") or "problems")


def _text_len(text: str) -> int:
    """作答字数：去掉空白后计数（中文按字，英文按字符，忽略 Markdown 记号影响小）。"""
    t = re.sub(r"\s+", "", str(text or ""))
    t = re.sub(r"[*_#>`$]", "", t)
    return len(t)


def _q_deduction(q: dict, t: dict, g: dict) -> tuple[float, list[str], list[str]]:
    """按题型算出**本题**扣分。返回 (扣分, 扣分明细, 适用规则名)。

    明细直接进报告（教师可核对"为什么扣这 5 分"）；扣分数值在这里算好返回，
    **不做字符串反解析**（反解析会因措辞调整而静默算错）。
    """
    mode = str(t.get("mode") or "errorCount")
    cap = float(t.get("perQuestionCap") or g.get("perQuestionCap") or 20)
    steps: list[str] = []
    rules: list[str] = []
    pts = 0.0

    # 通用：过程简略（全局 briefProcessDeduct）。**由 Python 统一扣**，
    # 不信模型自报的 deduct（否则规则卡改数值对模型无效）。
    #
    # D172 修复：抄写(topicMatch) / 翻译(translation) 的评阅范式**不评价推导逻辑**，
    # 模型即便把 reasoning.status 判成 brief，也不能再扣"过程简略"。
    # 否则会出现：抄写题明明只按主题+字数评，却因"没有推导过程"被额外 −5。
    brief = float(g.get("briefProcessDeduct") or 0)
    _brief_applicable = mode not in ("topicMatch", "translation")
    if (_brief_applicable
            and str((q.get("reasoning") or {}).get("status") or "") == "brief"
            and brief > 0):
        pts += brief
        steps.append(f"过程简略缺关键步骤 −{brief:g}")

    if mode == "errorCount":
        per = float(t.get("perErrorDeduct") or 5)
        counted, low_n = _counted_errors(q, g)
        d = min(len(counted) * per, cap)
        if d > 0:
            extra = f"（另有 {low_n} 处低置信度未计）" if low_n else ""
            steps.append(f"错误 {len(counted)} 处 × {per:g} = −{d:g}{extra}")
            pts += d
        rules.append("errorCount")

    elif mode == "missingPoints":
        per = float(t.get("perMissingPointDeduct") or 5)
        kps = [k for k in (q.get("key_points") or []) if isinstance(k, dict)]
        missing = [k for k in kps if not k.get("answered")]
        d = min(len(missing) * per, cap)
        if d > 0:
            names = "、".join(str(k.get("point") or "要点") for k in missing[:6])
            steps.append(f"未答到 {len(missing)} 个评阅要点 × {per:g} = −{d:g}：{names}")
            pts += d
        if t.get("requireDiagram") and q.get("has_diagram") is False:
            dd = float(t.get("missingDiagramDeduct") or 5)
            if dd > 0:
                steps.append(f"缺示意图 −{dd:g}")
                pts += dd
        rules.append("missingPoints")

    elif mode == "checklist":
        raw: dict = {}
        for key in ("copied", "covered"):
            v = q.get(key)
            if isinstance(v, dict):
                for k2, v2 in v.items():
                    if isinstance(v2, bool) and str(k2) not in raw:
                        raw[str(k2)] = v2
        items = [str(x) for x in (t.get("checklist") or [])]
        miss = [k for k in items if raw.get(k) is False]
        # D134-T4：summary 走**保底口径**（`summary_basis != "materials"`）时，
        # 缺项**不扣分**（没有课堂资料就没资格判"漏了什么"），只可能扣"过简"。
        basis = str(q.get("summary_basis") or "").strip().lower()
        fb = (t.get("fallback") or {}) if isinstance(t.get("fallback"), dict) else {}
        heuristic = bool(fb.get("enabled", True)) and basis != "materials"
        if heuristic and fb:
            per = float(fb.get("missingItemDeduct") or 0)
            if miss and per <= 0:
                steps.append(f"保底口径：未完成 {len(miss)} 项（缺项不扣分）：{'、'.join(miss)}")
        else:
            per = float(t.get("perMissingItemDeduct") or 5)
        d = min(len(miss) * per, cap) if per > 0 else 0.0
        if d > 0:
            steps.append(f"未完成 {len(miss)} 项 × {per:g} = −{d:g}：{'、'.join(miss)}")
            pts += d
        # 「总结过于简略」：仅保底口径下计分（字数以转写原文重算，不信模型自报）
        if heuristic and fb:
            min_chars = int(fb.get("minChars") or 0)
            fb_deduct = float(fb.get("minCharsDeduct") or 0)
            n_chars = _text_len(str(q.get("answer_text") or ""))
            if not n_chars and isinstance(q.get("answer_chars"), int):
                n_chars = int(q["answer_chars"])
            if min_chars > 0 and fb_deduct > 0 and n_chars < min_chars:
                steps.append(f"总结过于简略（{n_chars} 字 < {min_chars} 字） −{fb_deduct:g}")
                pts += fb_deduct
        rules.append("checklist")

    elif mode == "topicMatch":
        # D171-T3：抄写题 —— **只判两件事**：主题是否相符 + 字数是否充足。
        # 教师原话：
        #   「转写过程很可能多模态模型没有准确转写全部内容，造成理解歧义，
        #     抄写题不必要判断抄写内容的逻辑，只要内容跟题目末尾括号中文字主题一致就好，
        #     关键是要抄写一些内容，字数不宜太少。」
        # 注意：**不读 errors**（模型可能因逻辑问题生成 error，那会冤枉学生）。
        topic = str(q.get("topic_match") or "").strip().lower()
        mm_deduct = float(t.get("topicMismatchDeduct") or 20)
        d = 0.0
        if topic == "mismatch":
            d = mm_deduct
            steps.append(f"抄写内容与题目主题不符 −{d:g}")
        elif topic == "partial":
            d = mm_deduct / 2
            steps.append(f"抄写内容与题目主题部分相符 −{d:g}")
        # 字数：以转写原文重算，不信模型自报（与 lengthBased 同口径）
        a_chars = q.get("answer_chars")
        if not isinstance(a_chars, int):
            a_chars = _text_len(str(q.get("answer_text") or ""))
        min_chars = int(t.get("minChars") or 0)
        if min_chars > 0 and a_chars < min_chars:
            ratio = a_chars / min_chars
            tiers = sorted(((float(k), float(v)) for k, v in
                            (t.get("shortRatioDeduct") or {}).items()), key=lambda x: x[0])
            sd = 0.0
            for thr, val in tiers:
                if ratio < thr:
                    sd = val
                    break
            if sd > 0:
                steps.append(f"抄写 {a_chars} 字 / 下限 {min_chars} 字"
                             f"（{ratio * 100:.0f}%） −{sd:g}")
                d += sd
        pts += d
        rules.append("topicMatch")

    elif mode == "translation":
        # D174：翻译题**放宽**为「基本完成度」判据。教师原话：
        #   「主要看学生有没有翻译和回答基本问题，如果翻译完全不对则扣 5 分，
        #     如果没有回答问题则扣 5 分，如果字数少于题目描述，则扣 10 分。」
        # 与抄写题同理：**不读 errors**——文学作品翻译没有唯一标准答案，
        # 转录来自照片识别也会失真，逐词比对准确性会冤枉学生。
        d = 0.0
        rel = str(q.get("relevance") or "").strip().lower()
        wrong = float(t.get("translationWrongDeduct") or 0)
        if rel == "irrelevant" and wrong > 0:
            d += wrong
            steps.append(f"翻译完全不对 / 与题目无关 −{wrong:g}")
        unanswered = float(t.get("questionAnsweredDeduct") or 0)
        if q.get("question_answered") is False and unanswered > 0:
            d += unanswered
            steps.append(f"没有回答题目所问 −{unanswered:g}")
        # 字数：**以转写原文重算**（不信模型自报），不足题目要求才扣
        need = q.get("required_chars")
        if not isinstance(need, int) or need <= 0:
            need = int(t.get("minChars") or 0)
        a_chars = q.get("answer_chars")
        if not isinstance(a_chars, int):
            a_chars = _text_len(str(q.get("answer_text") or ""))
        short = float(t.get("shortAnswerDeduct") or 0)
        if need > 0 and short > 0 and a_chars < need:
            d += short
            steps.append(f"作答 {a_chars} 字 / 题目要求 {need} 字 −{short:g}")
        if t.get("logicErrorExempt", True) and (q.get("errors") or []):
            steps.append("译文准确性问题不扣分，已转为启发式提问")
        pts += d
        rules.append("translation")

    elif mode == "lengthBased":
        # 基准 = 题目字数 × factor，下限保护 max(factor×题长, floor)（docs/78 §3.3）
        q_chars = _text_len(str(q.get("question_text") or ""))
        factor = float(t.get("lengthFactor") or 3)
        floor_chars = float(t.get("lengthFloorChars") or 60)
        base_len = max(factor * q_chars, floor_chars)
        a_chars = q.get("answer_chars")
        if not isinstance(a_chars, int):
            a_chars = _text_len(str(q.get("answer_text") or ""))
        rel = str(q.get("relevance") or "relevant").lower()
        d = 0.0
        if rel == "irrelevant":
            d = float(t.get("irrelevantDeduct") or 20)
            if d > 0:
                steps.append(f"作答与题目无关 −{d:g}")
        elif base_len > 0:
            r = a_chars / base_len
            # 阈值**升序**遍历：低于多个档时取**最严的一档**（<50% 应得 −10，而不是 −5）
            tiers = sorted(((float(k), float(v)) for k, v in
                            (t.get("shortRatioDeduct") or {}).items()), key=lambda x: x[0])
            for thr, val in tiers:
                if r < thr:
                    d = val
                    break
            if d > 0:
                steps.append(f"作答 {a_chars} 字 / 基准 {base_len:g} 字（{r * 100:.0f}%） −{d:g}")
        if t.get("logicErrorExempt", True) and (q.get("errors") or []):
            steps.append("逻辑问题按规定不扣分，已转为启发式提问")
        pts += d
        rules.append("lengthBased")

    return min(pts, cap + brief), steps, rules


def _aggregate_summary_meta(result: dict, analysis: dict) -> None:
    """D134-T4：把 summary 题的**评阅依据**与**遗漏知识点**汇总到结果（两条路径共用）。

    - `knowledge_missing[]`：仅资料口径下模型才填（保底口径下必为空）；
    - `summary_basis`：`materials`（有课堂资料）| `heuristic`（通用保底粗判）。
      **降级必须可见**，学生报告里会据此加一段说明。
    """
    km: list[str] = []
    for q in (analysis.get("questions") or []):
        for k in (q.get("knowledge_missing") or []):
            k = str(k or "").strip()
            if k and k not in km:
                km.append(k)
    if km:
        result["knowledge_missing"] = km
    bases = {str(q.get("summary_basis") or "").strip().lower()
             for q in (analysis.get("questions") or []) if q.get("summary_basis")}
    bases.discard("")
    if bases:
        result["summary_basis"] = "materials" if bases == {"materials"} else "heuristic"
    # D159：标记"信息量不足"的题（供报告与教师复核）
    thin = thin_questions(analysis)
    if thin:
        result["thin_questions"] = thin


_LATE_SUBMISSION_RE = re.compile(r"补交|迟交|逾期|\blate\b", re.I)


def is_late_submission(status: "str | None") -> bool:
    """D234：平台提交状态是否表示补交/迟交。

    只认平台给出的**文字状态**，不根据分数、文件名或 AI 猜测。
    兼容学习通常见文案（“补交”“迟交”“逾期”）及英文 late。
    """
    return bool(_LATE_SUBMISSION_RE.search(str(status or "")))


def submission_meta(status: "str | None") -> dict:
    """把原始提交状态归一成可落盘/可用于报告的结构。"""
    text = " ".join(str(status or "").split())
    return {"status": text, "late": is_late_submission(text)}


def score_from_analysis(analysis: dict, quality: dict | None = None,
                        items: "list[dict] | None" = None, ws=None,
                        submission_status: str = "") -> dict:
    """D130：按**题目来源**分派扣分算法（不再一刀切"每错 −5"）。

    - items 提供每题 kind/题面（与 analysis.questions 按 id/序号对齐）；
    - ws 提供 `<ws>/grading-rules.json`；为 None 用默认规则；
    - 向后兼容：不传 items 时所有题按 `problems / errorCount`（= 旧行为）。
    - D234：`submission_status` 由平台提交清单传入；若为“补交/迟交”，
      Python 在**学术评分完成并应用 floor 后**再扣 `lateSubmissionDeduct`。
      AI 只输出分析 JSON，不参与这个扣分判断。

    全局规则（docs/78 §3.3）：
    - 过程简略逐题 −briefProcessDeduct（Python 统一扣，不信模型自报 deduct）；
    - **≥allBriefRatio 的题都简略 → 总分一次性 −allBriefDeduct**（不逐题累计）；
    - 缺签名 / 书写规范 / 总分底线沿用旧规则。
    """
    from .rules import global_rules, normalize_kind, resolve_item_kind
    g = global_rules(ws)
    item_by_no: dict[str, dict] = {}
    for it in (items or []):
        keys = {str(it.get("序号") or ""), str(it.get("no") or ""), str(it.get("id") or "")}
        for k in keys:
            if k:
                item_by_no[k] = it

    score = 100.0
    deductions: list[str] = []
    per_q_rule: list[dict] = []
    q_list = [q for q in (analysis.get("questions") or []) if isinstance(q, dict)]
    brief_n = 0
    # 只有适用"过程简略"规则的题型才进入分母；copy/translation 不应因
    # ≥80% 被判 brief 而触发全班性额外扣分。
    brief_eligible_n = 0

    per_question_raw: list[float] = []
    for q in q_list:
        qid = q.get("id", 0)
        it = item_by_no.get(str(qid)) or {}
        # D213：与提示词**同一解析口径**（kind > kb > tag > 模型自报 > problems）。
        # 旧实现没有 tag 回退 → plan 缺 kind/kb 时 innovation 题被按 problems 重扣。
        kind, kind_source = resolve_item_kind(it, q)
        t = dict(DEFAULT_TYPE_RULES(kind))
        if ws is not None:
            from .rules import type_rules
            t.update(type_rules(ws, kind))
        # 摄取题面/作答（长度档需要；预览/回灌时可能已带）
        if it.get("content") and not q.get("question_text"):
            q = {**q, "question_text": str(it.get("content"))}
        if it.get("kind") and not q.get("kind"):
            q["kind"] = it.get("kind")
        _mode = str(t.get("mode") or "errorCount")
        if _mode not in ("topicMatch", "translation"):
            brief_eligible_n += 1
            if str((q.get("reasoning") or {}).get("status") or "") == "brief":
                brief_n += 1
        d, steps, rules = _q_deduction(q, t, g)
        per_question_raw.append(d)
        if d > 0:
            score -= d
            deductions.append(f"第{qid}题 扣{d:g}分（{'；'.join(steps)}）")
        per_q_rule.append({"id": qid, "kind": kind, "kindSource": kind_source,
                           "source": it.get("kb") or it.get("tag") or kind,
                           "rules": rules, "deduct": d, "detail": steps})

    # 全局惩戒：≥80% 题目"过程简略" → 总分一次性 −5
    ratio = float(g.get("allBriefRatio") or 0.8)
    all_brief = brief_eligible_n > 0 and (brief_n / brief_eligible_n) >= ratio
    all_brief_deduct = 0.0
    if all_brief:
        all_brief_deduct = float(g.get("allBriefDeduct") or 0)
        if all_brief_deduct > 0:
            score -= all_brief_deduct
            deductions.append(
                f"整体过程简略（{brief_n}/{len(q_list)} 题，≥{ratio * 100:.0f}%）"
                f" −{all_brief_deduct:g}（一次性）")

    # 缺示意图：**不再**按"题数 × 5"另算（qa/copy/summary 已在题型内计，
    # problems 的缺图属提示不扣分）——保留全局放宽逻辑给旧调用方兼容
    if not g.get("countLowConfidence"):
        pass

    if not analysis.get("has_signature", True):
        d = float(g.get("noSignatureDeduct") or 0)
        if d > 0:
            score -= d
            deductions.append(f"无签名 −{d:g}")

    if quality:
        hw_bad = sum(1 for k, bad in (("handwriting", "潦草"), ("clarity", "模糊"),
                                      ("organization", "杂乱"))
                     if quality.get(k) == bad)
        d = min(hw_bad * 5, float(g.get("writingDeduct") or 0))
        if d > 0:
            score -= d
            deductions.append(f"书写规范问题 −{d:g}")

    floor = float(g.get("floor") or 0)
    academic_score = max(floor, round(score)) if q_list else int(floor)
    final_score = academic_score

    # D234：提交状态是**程序侧事实**，在学术分（含 floor）确定后单独调整。
    # 这样 AI 分析 JSON 不需要、也不允许自己判断“补交扣几分”。
    submission = submission_meta(submission_status)
    score_adjustments: list[dict] = []
    late_deduct = 0.0
    if submission["late"]:
        late_deduct = float(g.get("lateSubmissionDeduct") or 0)
        if late_deduct > 0:
            final_score = max(0, round(float(final_score) - late_deduct))
            deductions.append(
                f"补交/迟交（提交状态：{submission['status'] or '补交'}）"
                f" −{late_deduct:g}（程序按提交状态扣分）")
            score_adjustments.append({
                "kind": "late-submission",
                "deduct": late_deduct,
                "status": submission["status"],
                "reason": "平台提交状态为补交/迟交",
            })

    # 每题分数：均分基线 → 逐题扣 → 差值法回吞全局扣分（保持旧口径）
    per_question_scores: list[float] = []
    if q_list:
        base = 100 // len(q_list)
        remainder = 100 % len(q_list)
        raw_scores = []
        for idx, q in enumerate(q_list):
            s = base + (1 if idx < remainder else 0)
            s -= per_question_raw[idx]
            raw_scores.append(max(0.0, float(s)))
        raw_total = sum(raw_scores)
        diff = raw_total - final_score
        if diff > 0:
            for i in range(len(raw_scores) - 1, -1, -1):
                if diff <= 0:
                    break
                take = min(diff, raw_scores[i])
                raw_scores[i] -= take
                diff -= take
        per_question_scores = [max(0, round(s)) for s in raw_scores]

    return {
        "total_score": final_score,
        # 便于审计/成绩源核对：AI 学术分 → 程序提交状态调整 → 最终分
        "academic_score": academic_score,
        "submission": submission,
        "score_adjustments": score_adjustments,
        "per_question_scores": per_question_scores,
        "deductions": deductions,
        "strengths": analysis.get("strengths", []),
        "weaknesses": analysis.get("weaknesses", []),
        "summary": analysis.get("summary", ""),
        "guidance": analysis.get("guidance", ""),
        # D130：逐题来源/适用规则/扣分明细（报告"本题来源 + 适用规则"用）
        "per_question_rules": per_q_rule,
        "all_brief": all_brief,
        # D213：题库未识别（回落到 problems）的题号——教师可据此检查作业纸题目来源
        "kind_fallback_questions": [r["id"] for r in per_q_rule
                                    if r.get("kindSource") == "fallback"],
    }


def DEFAULT_TYPE_RULES(kind: str) -> dict:
    """默认题型规则（不读 ws；供 score_from_analysis 无 ws 时用）。"""
    from .rules import DEFAULT_RULES, normalize_kind
    return dict(DEFAULT_RULES["types"][normalize_kind(kind)])


# ---- 批语 Markdown：函数级搬运自 evaluator.build_feedback_md ----
def thin_questions(analysis: dict, *, min_note: int = 12) -> list[str]:
    """D159：找出"信息量不足"的题目（教师反馈批阅太简略）。

    判定：某题**既没有 correct_points，也没有 errors**，
    且 `reasoning.note` 短于 `min_note` 字 —— 这条评阅等于没写。

    返回题号列表（供报告标注"本题评阅信息不足，建议复核"）。
    """
    out: list[str] = []
    for q in ((analysis or {}).get("questions") or []):
        if not isinstance(q, dict):
            continue
        has_cp = any(str(x).strip() for x in (q.get("correct_points") or []))
        has_err = bool(q.get("errors"))
        note = str((q.get("reasoning") or {}).get("note") or "").strip()
        if not has_cp and not has_err and len(note) < min_note:
            out.append(str(q.get("id") or "?"))
    return out


def build_feedback_md(result: dict, student_name: str = "学生",
                      homework_name: str = "", analysis: dict | None = None) -> str:
    lines: list[str] = []
    t = f"# 作业批阅报告：{homework_name}" if homework_name else "# 作业批阅报告"
    lines += [t, f"**学生：{student_name}**", "---", "## 评分",
              f"**总分：{result.get('total_score', '?')} / 100**"]
    # D234：纯文本批语通道也要能看到平台状态（报告图通道另在 report 中展示）。
    _sub = result.get("submission") if isinstance(result.get("submission"), dict) else {}
    if str(_sub.get("status") or "").strip():
        lines.append(f"**平台状态：** {str(_sub.get('status')).strip()}")
    for d in result.get("deductions", []):
        lines.append(f"- {_as_text(d)}")
    # 逐题题型以**算分结果**为准（模型不一定输出 kind，旧 plan 也可能没有），
    # 避免 copy 题被模型自报成 problems 后又把"推导问题"展示给学生。
    kind_by_id = {str(r.get("id")): str(r.get("kind") or "")
                  for r in (result.get("per_question_rules") or [])
                  if isinstance(r, dict)}
    low_items: list[str] = []
    for q in (analysis or result.get("analysis", {})).get("questions", []):
        if not isinstance(q, dict):
            continue
        qkind = kind_by_id.get(str(q.get("id"))) or str(q.get("kind") or "")
        is_copy = qkind == "copy"
        lines += ["", f"### 第 {q.get('id', '?')} 题"]
        if is_copy:
            # 抄写题只按主题一致 + 字数评阅，不向学生展示逻辑/推导/公式正确性等
            # 模型附带意见——这些意见既不计分，也会让批阅显得"仍然很严格"。
            lines.append("- 抄写题按「内容与主题是否相符 + 字数是否充足」评阅，"
                         "不评价推导、计算与逻辑。")
        else:
            rn = (q.get("reasoning") or {}).get("note", "")
            if rn:
                lines.append(f"**思路：**{_as_text(rn)}")
        # 做对之处
        for cp in q.get("correct_points") or []:
            lines.append(f"- ✅ **做对：**{_as_text(cp)}")
        errors = [] if is_copy else (q.get("errors") or [])
        for e in errors:
            if not isinstance(e, dict):
                continue
            conf = str(e.get("confidence") or "high").lower()
            if conf == "low":
                # 低置信度：只在"不确定项"里提示，不计分
                low_items.append(
                    f"第 {q.get('id', '?')} 题：{_as_text(e.get('description', ''))}"
                    + (f"（依据：{_as_text(e.get('evidence'))}）" if e.get("evidence") else ""))
                continue
            desc = e.get("description", "")
            lines.append(f"- ❌ **问题：**{_as_text(desc)}")
            if e.get("why"):
                lines.append(f"  - **为什么：**{_as_text(e['why'])}")
            if e.get("evidence"):
                lines.append(f"  - **你的原文：**`{_as_text(e['evidence'])}`")
            if e.get("guidance"):
                lines.append(f"  - **想一想：**{_as_text(e['guidance'])}")
        # D176：只有**该题型/题干**需要示意图时才提示；翻译/抄写等不要求画图，
        # 即便模型把 has_diagram 判成 false 也不该给学生"缺图"提示。
        if not q.get("has_diagram", True) and qkind in ("qa", "summary", "problems"):
            lines.append("- 提示：缺少示意图，请补上。")
    _thin = result.get("thin_questions") or []
    if _thin:
        lines += ["", "---", "## 关于本次批阅",
                  f"第 {'、'.join(str(x) for x in _thin)} 题的自动评阅**信息量偏少**"
                  "（未给出具体做对/做错之处），建议教师复核后补充批语。"]
    if str(result.get("summary_basis") or "") == "heuristic":
        lines += ["", "---", "## 关于总结题",
                  "本次总结题按**通用标准**评阅（未结合本堂课授课资料），"
                  "因此只检查是否归纳了知识点、是否有公式或推导、"
                  "示意图是否给出、篇幅是否过短，**不判断漏掉了哪些具体知识点**。"]
    # 整体引导
    g = (analysis or result.get("analysis", {})).get("guidance", result.get("guidance", ""))
    if g:
        lines += ["", "---", "## 整体思考", _as_text(g)]
    for s in result.get("strengths", []):
        lines.append(f"- 值得肯定：{_as_text(s)}")
    # D98-B5：低置信度"不确定项"单列（未计入扣分，供教师复核）
    if low_items:
        lines += ["", "---", "## 待教师确认（AI 低置信度，未计分）"]
        lines += [f"- {x}" for x in low_items]
    lines += ["", "---", "*AI 辅助批阅*"]
    return "\n".join(lines)


def _answer_text_of(t_data: dict, qid) -> str:
    """从结构化转写里取某题的学生作答原文（按题号匹配；兼容 str/int 题号）。"""
    want = str(qid).strip()
    for it in (t_data.get("items") or []):
        if not isinstance(it, dict):
            continue
        no = str(it.get("no") or "").strip()
        if no and no == want:
            return str(it.get("answer") or "")
    return ""


def _enrich_questions(analysis: dict, items: "list[dict] | None", t_data: dict) -> None:
    """就地补 `question_text` / `answer_text` / `kind`（供按题型计分）。"""
    from .rules import resolve_item_kind
    item_by_no: dict[str, dict] = {}
    for it in (items or []):
        for k in (str(it.get("序号") or ""), str(it.get("no") or ""),
                  str(it.get("id") or "")):
            if k:
                item_by_no[k] = it
    for q in (analysis.get("questions") or []):
        if not isinstance(q, dict):
            continue
        qid = q.get("id")
        it = item_by_no.get(str(qid)) or {}
        if not q.get("question_text"):
            q["question_text"] = str(it.get("content") or "")
        # D213：与提示词/算分共用同一口径（item.kind > kb > tag > 模型自报）。
        # 不能只看 item.kind/kb：旧 plan 可能只有作业纸 tag（copyonly≈copy），
        # 否则报告会误以为 copy 题是 problems。
        q["kind"] = resolve_item_kind(it, q)[0]
        if not q.get("answer_text"):
            txt = _answer_text_of(t_data, qid)
            if txt:
                q["answer_text"] = txt
                # 以转写原文为准：模型自报的 answer_chars 不可信（可能整体估算/幻觉），
                # 有原文时一律用原文重算（长度档扣分依赖该数值）。
                q["answer_chars"] = _text_len(txt)


def evaluate_student(client: LLMClient, transcript_file: Path, items: list[dict],
                     out_dir: Path, homework_name: str = "",
                     model: str | None = None, ws=None,
                     align: "dict | None" = None,
                     submission_status: str = "") -> Path:
    """评阅一份转录 → evaluations/<student>.json + .md 批语。

    D130：`ws` 用于读 `<ws>/grading-rules.json`（规则卡改数值后**新批阅**生效）
    与受控知识点词表；为 None 时用内置默认规则。
    """
    t_data = json.loads(Path(transcript_file).read_text(encoding="utf-8"))
    student = t_data.get("student") or Path(transcript_file).stem
    # D127：结构化转写 → 渲染成"题目/作答/示意图"分明的 markdown 再喂给评阅
    from .transcribe import transcript_to_markdown
    markdown_text = transcript_to_markdown(t_data)
    quality = t_data.get("quality")

    # D216：用程序对齐结果给每题补**真实题库**（kindSource=align），并按对齐结论裁剪提示词
    if isinstance(align, dict) and align.get("questionMap"):
        kb_by_no = {str(m.get("padNo") or ""): str(m.get("kb") or "")
                    for m in align["questionMap"] if isinstance(m, dict)}
        patched = []
        for it in items or []:
            it2 = dict(it)
            k = str(it2.get("序号") or it2.get("no") or "")
            kb = kb_by_no.get(k)
            if kb and not str(it2.get("kb") or "").strip():
                it2["kb"] = kb
                it2["_kindSource"] = "align"
            patched.append(it2)
        items = patched
    analysis = analyze(client, build_user_prompt(items, markdown_text, student, ws=ws,
                                                 align=align),
                       ws=ws,
                       model=model)
    # D179：analyze 返回后立即归一化，确保顶层非 dict 等异常结构先降级，
    # 再进入 _enrich_questions / score_from_analysis / build_feedback_md。
    analysis, shape_fixes = _normalize_analysis_shape(analysis)
    if shape_fixes:
        logger.warning(f"[{student}] analysis shape 已归一化: {shape_fixes}")

    # D130：把**题面**与**学生作答原文**注入每题（长度档需要题长；qa 缺图判定也可能用到），
    # 模型自报的 answer_chars 只作参考，Python 以转写原文为准（防模型少报字数）。
    _enrich_questions(analysis, items, t_data)

    # D127：题目一致性**交给 LLM 判断**（prompt 已要求先判题目再评阅）。
    # 兼容 status / match 两种字段；只做教师侧提示，不自动扣分（用户拍板）。
    match = analysis.get("question_match", {}) or {}
    if "match" in match:
        substitution = (match.get("match") is False)
    else:
        substitution = (match.get("status") is False)
    result = score_from_analysis(analysis, quality=quality, items=items, ws=ws,
                                 submission_status=submission_status)
    result["analysis"] = analysis
    if isinstance(align, dict):
        # D216：对齐证据（只读）：verdict / 覆盖率 / 建议作业纸 / 逐题 kb
        result["align"] = align
    if quality:
        result["quality"] = quality
    # D216：程序对齐（mismatch 仅警告、仍出分）与模型判断合并：
    #   - align=mismatch → 记 suspected-substitution（供教师核对），但不阻断、不扣分；
    #   - question_match 保留模型证据（reason/note），并标注来源与对齐结论。
    _align_verdict = str((align or {}).get("verdict") or "") if isinstance(align, dict) else ""
    _align_mismatch = (_align_verdict == "mismatch")
    if substitution or _align_mismatch:
        result["verdict"] = "suspected-substitution"
        # D127：**不再**写进 deductions（会出现在学生报告正文里，等于给学生贴标签）。
        # 仅保留在 evaluations/*.json + 教师侧提示，供人工确认是否为学生自制作业纸。
        logger.warning(f"[{student}] 题目与作业纸不一致："
                       f"{(align or {}).get('reason') or match.get('reason') or match.get('note')}")
    else:
        result["verdict"] = "normal"
    if isinstance(align, dict):
        result["question_match"] = {
            **(match if isinstance(match, dict) else {}),
            "status": (not _align_mismatch) and bool((match or {}).get("status", True)),
            "source": "align-python",
            "alignVerdict": _align_verdict,
            "alignReason": str(align.get("reason") or ""),
            "coverage": align.get("coverage"),
            "bestTag": align.get("bestTag"),
            "bestPadId": align.get("bestPadId"),
        }
    else:
        result["question_match"] = match

    result["feedback_md"] = build_feedback_md(result, student, homework_name,
                                              analysis=analysis)
    result.update({
        "student": student,
        "homework": homework_name,
        "model": model or client.evaluation_model,
        "version": "assist-engine 0.1.0 (migrated from 2601playwright v0.3.0)",
        "_eval_version": 1,
        "timestamp": time.strftime("%Y-%m-%d %H:%M"),
        "_name_match": t_data.get("_name_match", True),
        # D127 审计：本次评阅实际使用的作业纸与题号（便于事后核对"是否用对了作业纸"）
        "audit": {
            "pad_id": str((items[0] or {}).get("padId") or "") if items else "",
            "question_numbers": [str(it.get("序号") or "") for it in (items or [])],
            "question_count": len(items or []),
        },
    })
    # D127：汇总本份作答中出现的知识点（供教师总结报告聚合，无需再给题目做标注）
    _ks: list[str] = []
    for _q in (analysis.get("questions") or []):
        for _e in (_q.get("errors") or []):
            for _k in (_e.get("knowledge") or []):
                _k = str(_k or "").strip()
                if _k and _k not in _ks:
                    _ks.append(_k)
    result["knowledge"] = _ks
    # D131-T21c + D134-T4：summary 题的遗漏知识点与评阅依据（共用汇总函数）
    _aggregate_summary_meta(result, analysis)


    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / f"{student}.json"
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    if result.get("feedback_md"):
        out.with_suffix(".md").write_text(result["feedback_md"], encoding="utf-8")
    if substitution:
        logger.warning(f"[{student}] 疑似顶替作业（与任务包题目无关）：{match.get('note')}")
    if not result["_name_match"]:
        logger.warning(f"[{student}] 转录姓名可能不匹配，请人工复核")
    return out


# ---------------- D98-B6：batch 结果回灌（下载的 JSONL → evaluations/*.json） ----------------

def build_result_from_analysis(analysis: dict, *, student: str, quality: "dict | None" = None,
                               homework_name: str = "", model: str = "",
                               name_match: bool = True, items=None, ws=None,
                               submission_status: str = "") -> dict:
    """把**单条 analysis**变成与 evaluate_student 同结构的评阅结果（供 batch 回灌）。

    D130：`items`/`ws` 与 `evaluate_student` 同口径（按题目来源分派扣分）。
    """
    # D179：批量回灌路径也要先归一化，避免在线正常、批量崩溃。
    analysis, shape_fixes = _normalize_analysis_shape(analysis)
    if shape_fixes:
        logger.warning(f"[{student}] analysis shape 已归一化: {shape_fixes}")

    match = analysis.get("question_match", {}) if isinstance(analysis, dict) else {}
    # D127：与 evaluate_student 同口径 —— 只记 verdict 供教师侧提示，**不写进 deductions**
    # （写进去就会出现在学生报告正文里，等于给学生贴"顶替"标签）。
    substitution = (match.get("match") is False) if "match" in match \
        else (match.get("status") is False)
    result = score_from_analysis(analysis or {}, quality=quality, items=items, ws=ws,
                                 submission_status=submission_status)
    result["analysis"] = analysis
    if quality:
        result["quality"] = quality
    result["verdict"] = "suspected-substitution" if substitution else "normal"
    result["question_match"] = match
    result["feedback_md"] = build_feedback_md(result, student, homework_name, analysis=analysis)
    result["feedback_md"] = build_feedback_md(result, student, homework_name,
                                              analysis=analysis or {})
    # D134-T4：与 evaluate_student 同口径（summary 依据 / 遗漏知识点）
    _aggregate_summary_meta(result, analysis or {})
    result["feedback_md"] = build_feedback_md(result, student, homework_name,
                                              analysis=analysis or {})
    result.update({
        "student": student,
        "homework": homework_name,
        "model": model,
        "_source": "llm_batch",
        "_eval_version": 2,
        "timestamp": time.strftime("%Y-%m-%d %H:%M"),
        "_name_match": bool(name_match),
    })
    return result


def write_result(result: dict, out_dir: Path) -> Path:
    """把评阅结果写为 evaluations/<student>.json + .md。"""
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / f"{result['student']}.json"
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    if result.get("feedback_md"):
        out.with_suffix(".md").write_text(result["feedback_md"], encoding="utf-8")
    return out
