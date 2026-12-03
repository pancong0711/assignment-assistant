"""D75-1b/c：作答页只读探针 + 学生图片/两栏批语下载。

只读保证：只放行 GET/HEAD/OPTIONS（+ 调用方显式传入的只读 POST 白名单）；
被拦下的非 GET 全部记录到 probe/aborted，便于补白名单或排查。
"""
from __future__ import annotations

import json
import os
import time
from pathlib import Path
from urllib.parse import urlparse

from .extractor import extract_image_urls_from_html, html_to_text


def _install_route(ctx, aborted: list, allow_post: "list[str] | None" = None):
    allow = tuple(allow_post or ())

    def handler(route, request):
        m = (request.method or "").upper()
        if m in ("GET", "HEAD", "OPTIONS") or any(p in request.url for p in allow):
            return route.continue_()
        aborted.append({"method": m, "url": request.url[:300]})
        return route.abort()

    ctx.route("**/*", handler)


def _students_from_mark(page, course_id: str, class_id: str, work_id: str) -> list[dict]:
    from .extractor import JS_REVIEW, MARK_URL, parse_work_answer_id
    page.goto(MARK_URL.format(course=course_id, clazz=class_id, work=work_id),
              wait_until="domcontentloaded", timeout=60000)
    page.wait_for_timeout(3000)
    rows = page.evaluate(JS_REVIEW) or []
    out = []
    for r in rows:
        wa = parse_work_answer_id(r.get("review_path") or "")
        if r.get("name") and wa:
            out.append({"name": r.get("name"), "status": r.get("status") or "",
                        "workAnswerId": wa, "review_path": r.get("review_path") or ""})
    return out


def _detail_summary(detail: dict) -> dict:
    detail = detail or {}
    return {
        "images": len(detail.get("images") or []),
        "comment_len": len(detail.get("comment") or ""),
        "comment_images": len(extract_image_urls_from_html(detail.get("comment") or "")
                             + extract_image_urls_from_html(detail.get("ueditor0") or "")),
        "per_question_comments": len(detail.get("per_question_comments") or []),
        "per_question_comment_images": sum(
            len(extract_image_urls_from_html(t or ""))
            for t in (detail.get("per_question_comments") or [])),
        "score": detail.get("score") or "",
        "error": detail.get("error") or "",
    }


def probe_review(storage, course_id: str, class_id: str, work_id: str, *,
                 sample: int = 1, use_fallback: bool = False,
                 allow_post: "list[str] | None" = None) -> dict:
    """只读探针：打开列表页 + 前 N 个学生详情页，记录被拦截的非 GET 请求与字段命中。"""
    from playwright.sync_api import sync_playwright
    from .session import check_session, _launch
    from .extractor import JS_REVIEW_DETAIL, review_work_url
    storage = Path(storage)
    chk = check_session(storage)
    rep: dict = {"ok": False, "aborted": [], "students": [], "details": []}
    if chk.get("verdict") != "alive":
        rep.update({"error": "session dead", "hint": chk.get("hint", "请先 assist xxt login")})
        return rep
    with sync_playwright() as pw:
        browser = _launch(pw, headless=True)
        ctx = browser.new_context(storage_state=str(storage),
                                  viewport={"width": 1440, "height": 1000}, locale="zh-CN")
        aborted: list = []
        _install_route(ctx, aborted, allow_post)
        page = ctx.new_page()
        students = _students_from_mark(page, course_id, class_id, work_id)
        rep["students"] = [{"name": s["name"], "status": s["status"],
                            "workAnswerId": s["workAnswerId"]} for s in students]
        for s in students[: max(1, int(sample))]:
            sp = ctx.new_page()
            try:
                sp.goto(review_work_url(course_id, class_id, work_id,
                                        s["workAnswerId"], fallback=use_fallback),
                        wait_until="load", timeout=60000)
                sp.wait_for_timeout(2000)
                detail = sp.evaluate(JS_REVIEW_DETAIL)
            except Exception as exc:  # noqa: BLE001
                detail = {"error": str(exc)[:200]}
            rep["details"].append({"name": s["name"], "workAnswerId": s["workAnswerId"],
                                   **_detail_summary(detail)})
            sp.close()
        browser.close()
    rep.update({"ok": True, "aborted": aborted})
    return rep


def download_review(storage, home, course_id: str, class_id: str, work_id: str, *,
                    course_name: str = "", class_name: str = "", work_name: str = "",
                    use_fallback: bool = False, limit: int = 0,
                    allow_post: "list[str] | None" = None,
                    months: int = 6, mode: str = "missing") -> dict:
    """逐生下载作答图片 + 两栏批语，写 students.json；返回回执。"""
    from playwright.sync_api import sync_playwright
    from .session import check_session, _launch
    from .extractor import JS_REVIEW_DETAIL, review_work_url
    from . import review as review_store
    storage = Path(storage)
    chk = check_session(storage)
    if chk.get("verdict") != "alive":
        return {"ok": False, "error": "session dead",
                "hint": chk.get("hint", "请先 assist xxt login")}
    wdir = review_store.work_dir(home, class_id, work_id)
    wdir.mkdir(parents=True, exist_ok=True)
    mode = str(mode or "update").lower()
    if mode not in ("full", "missing", "update", "comments-only"):
        return {"ok": False, "error": f"unsupported mode: {mode}"}
    # D212：update/full 走“覆盖 + 历史归档 + 孤儿清理”；missing 保持旧行为
    from . import review_history as RH
    stats = {"new": 0, "updated": 0, "unchanged": 0, "archived": 0, "orphans": 0}
    # D212：历史目录**按需创建**（内容全未变时不留空目录）
    _hist_holder: dict = {"dir": None}

    def _hist_dir():
        if _hist_holder["dir"] is None:
            _hist_holder["dir"] = RH.new_history_dir(wdir)
        return _hist_holder["dir"]

    hist_dir = _hist_dir if mode in ("update", "full") else None
    old_manifest = review_store.read_manifest(home, class_id, work_id) or {}
    old_by_key = {}
    for st in old_manifest.get("students") or []:
        key = str(st.get("workAnswerId") or st.get("name") or "")
        if key:
            old_by_key[key] = st
    aborted: list = []
    students_out: list = []
    steps: list = []
    total_images = 0
    with sync_playwright() as pw:
        browser = _launch(pw, headless=True)
        ctx = browser.new_context(storage_state=str(storage),
                                  viewport={"width": 1440, "height": 1000}, locale="zh-CN")
        _install_route(ctx, aborted, allow_post)
        page = ctx.new_page()
        students = _students_from_mark(page, course_id, class_id, work_id)
        if limit and int(limit) > 0:
            students = students[: int(limit)]
        for idx, s in enumerate(students, 1):
            sp = ctx.new_page()
            imgs: list[str] = []
            detail: dict = {}
            try:
                sp.goto(review_work_url(course_id, class_id, work_id,
                                        s["workAnswerId"], fallback=use_fallback),
                        wait_until="load", timeout=60000)
                sp.wait_for_timeout(2000)
                detail = sp.evaluate(JS_REVIEW_DETAIL) or {}
                def _save(url: str, idx: int, kind: str, qidx=None, force: bool = True):
                    nonlocal total_images
                    try:
                        ext = os.path.splitext(urlparse(url).path)[1] or ".jpg"
                        if kind == "comment":
                            fn_probe = review_store.comment_image_filename(
                                s["name"], class_name or class_id, work_name or work_id,
                                idx, ext, qidx=qidx)
                        else:
                            fn_probe = review_store.image_filename(
                                s["name"], class_name or class_id, work_name or work_id, idx, ext)
                        if not force and (wdir / fn_probe).is_file():
                            return fn_probe
                        if url.startswith("data:image/"):
                            import base64 as _b64
                            import re as _re
                            m = _re.match(r"data:image/([a-zA-Z0-9.+-]+);base64,(.*)", url, _re.S)
                            if not m:
                                return ""
                            raw_ext = m.group(1).lower()
                            ext = "." + ("jpg" if raw_ext in ("jpeg", "jpg") else raw_ext)
                            body = _b64.b64decode(m.group(2))
                        else:
                            resp = ctx.request.get(url, timeout=30000,
                                                   headers={"Referer": sp.url})
                            if not resp.ok:
                                return ""
                            body = resp.body()
                        if kind == "comment":
                            fn = review_store.comment_image_filename(
                                s["name"], class_name or class_id, work_name or work_id,
                                idx, ext, qidx=qidx)
                        else:
                            fn = review_store.image_filename(
                                s["name"], class_name or class_id, work_name or work_id, idx, ext)
                        if mode in ("update", "full"):
                            # D212：内容未变 → 不写盘；变了 → 归档旧文件后原子写
                            RH.save_file(wdir, fn, body, hist_dir, stats)
                        else:
                            (wdir / fn).write_bytes(body)
                        total_images += 1
                        return fn
                    except Exception:  # noqa: BLE001
                        return ""

                old_st = old_by_key.get(str(s.get("workAnswerId") or s.get("name") or "")) or {}
                if mode != "comments-only":
                    for n, url in enumerate(detail.get("images") or [], 1):
                        fn = _save(url, n, "answer", force=(mode in ("full", "update")))
                        if fn:
                            imgs.append(fn)
                    if mode == "missing" and not imgs:
                        imgs = [x for x in (old_st.get("images") or []) if (wdir / x).is_file()]
                else:
                    # D239：仅更新批语/分数时**必须保留原有作答图引用**。
                    # 此前 imgs 初始化为 []，comments-only 会把 manifest 的 images
                    # 全部写成空，导致逐生审核显示“该生没有已下载的作答图”，
                    # 实际文件却还在目录里。
                    imgs = [x for x in (old_st.get("images") or []) if (wdir / x).is_file()]
                # D239：missing 模式可以复用旧批语**文字**，但绝不能复用已删除的
                # 图片文件名；图片 URL 必须重新解析，缺失文件按需补下。
                reuse_comment_text = mode == "missing" and bool(
                    old_st.get("comment") or old_st.get("comment_text")
                    or old_st.get("comment_images"))
                comment_text = ((old_st.get("comment") or "")
                                if reuse_comment_text else (detail.get("comment") or ""))
                comment_text2 = ((old_st.get("comment_text") or "")
                                 if reuse_comment_text else html_to_text(comment_text))
                comment_imgs = [x for x in (old_st.get("comment_images") or [])
                                if (wdir / x).is_file()] if mode == "missing" else []
                # 批语图片 URL 永远以本次详情页为准；详情页没有时才用旧 HTML 兜底。
                comment_urls = (extract_image_urls_from_html(detail.get("comment") or "")
                                + extract_image_urls_from_html(detail.get("ueditor0") or ""))
                if not comment_urls and mode == "missing":
                    comment_urls = (extract_image_urls_from_html(old_st.get("comment") or "")
                                    + extract_image_urls_from_html(old_st.get("ueditor0") or ""))
                seen_c = set()
                for n, url in enumerate(comment_urls, 1):
                    if url in seen_c:
                        continue
                    seen_c.add(url)
                    fn = _save(url, len(comment_imgs) + 1, "comment",
                               force=(mode in ("full", "update")))
                    if fn:
                        comment_imgs.append(fn)
                # 题目批语同上：missing 复用文字，但图片引用只保留仍存在的文件，
                # 其余从本次详情页重新下载。
                re_use_q = mode == "missing" and bool(old_st.get("per_question_comments"))
                old_q_imgs = old_st.get("per_question_comment_images") or []
                old_q_texts = old_st.get("per_question_comments") or []
                new_q_texts = detail.get("per_question_comments") or []
                q_count = max(len(new_q_texts), len(old_q_texts) if re_use_q else 0)
                q_imgs: list = []
                for qi in range(1, q_count + 1):
                    txt = (new_q_texts[qi - 1] if qi <= len(new_q_texts)
                           else (old_q_texts[qi - 1] if qi <= len(old_q_texts) else ""))
                    one: list[str] = []
                    if mode == "missing" and qi <= len(old_q_imgs):
                        one = [x for x in (old_q_imgs[qi - 1] or [])
                               if isinstance(x, str) and (wdir / x).is_file()]
                    for url in extract_image_urls_from_html(txt or ""):
                        fn = _save(url, len(one) + 1, "comment", qidx=qi,
                                   force=(mode in ("full", "update")))
                        if fn:
                            one.append(fn)
                    q_imgs.append(one)
                steps.append({"action": "下载学生作答",
                              "detail": f'{s["name"]}: {len(imgs)} 张图',
                              "ts": time.strftime("%H:%M:%S")})
            except Exception as exc:  # noqa: BLE001
                detail = {"error": str(exc)[:200]}
                steps.append({"action": "下载失败", "detail": f'{s["name"]}: {exc}'[:120],
                              "ts": time.strftime("%H:%M:%S")})
            finally:
                sp.close()
            students_out.append({
                "studentId": "",
                "name": s["name"],
                "workAnswerId": s["workAnswerId"],
                "status": s.get("status") or "",
                "images": imgs,
                "comment": comment_text,
                "comment_text": comment_text2,
                "comment_images": comment_imgs,
                "per_question_comments": (old_st.get("per_question_comments") or []) if re_use_q
                    else (detail.get("per_question_comments") or []),
                "per_question_comment_texts": (old_st.get("per_question_comment_texts") or []) if re_use_q
                    else [html_to_text(t or "") for t in (detail.get("per_question_comments") or [])],
                "per_question_comment_images": q_imgs,
                "ueditor0": detail.get("ueditor0") or old_st.get("ueditor0") or "",
                "score": detail.get("score") or old_st.get("score") or "",
                "error": detail.get("error") or "",
            })
        browser.close()
    # D212：按新 manifest 引用集合清理孤儿（update/full 才做）
    keep = RH.manifest_keep_names(students_out)
    orphans_moved: list = []
    if mode in ("update", "full"):
        orphans_moved = RH.cleanup_orphans(wdir, keep, hist_dir, stats)
        try:
            RH.prune_history(wdir, days=30)
        except Exception:  # noqa: BLE001
            pass
    manifest = {
        "classId": str(class_id), "workId": str(work_id), "courseId": str(course_id),
        "courseName": course_name, "className": class_name or str(class_id),
        "workName": work_name or str(work_id),
        "generated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "mode": mode,
        "stats": stats,
        "students": students_out, "aborted": aborted[:80],
    }
    # 重新下载成功后必须清掉“图片已删除”标记，否则索引/预览会继续把图片区
    # 隐藏为“图片已删除”，教师看到的就是“补下成功但页面没变化”。
    restored_imgs = any(
        (s.get("images") or s.get("comment_images")
         or any(x for x in (s.get("per_question_comment_images") or [])))
        for s in students_out)
    if restored_imgs:
        manifest["images_deleted"] = False
        manifest["images_restored_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
    elif old_manifest.get("images_deleted"):
        manifest["images_deleted"] = True
    mp = review_store.write_manifest(home, class_id, work_id, manifest)
    try:
        pruned = review_store.prune_review(home, months=months)
    except Exception:  # noqa: BLE001
        pruned = None
    return {"ok": True, "classId": str(class_id), "workId": str(work_id),
            "students": len(students_out), "images": total_images,
            "comment_images": sum(len(s.get("comment_images") or [])
                                  + sum(len(x) for x in (s.get("per_question_comment_images") or []))
                                  for s in students_out),
            "aborted": len(aborted), "manifest": str(mp), "out_dir": str(wdir),
            "steps": steps, "pruned": pruned,
            "stats": stats, "orphans": orphans_moved[:50],
            "historyDir": str(_hist_holder["dir"]) if _hist_holder["dir"] else ""}
