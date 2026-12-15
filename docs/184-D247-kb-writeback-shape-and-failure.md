# D247：题库样式写回形状兼容 + 失败不再静默覆盖

> 日期：2026-12-15
> 状态：已完成
> 关联：D59/B4（样式保留写回）、D221（写回路径与备份）、D223/D224（题图链路）

## 0. 教师现象

题库编辑器点「写回 problems.xlsx」后页面显示：

```
已写回 kb/problems.xlsx（旧文件已备份到 .history/20261215-181054/problems.xlsx）；
引擎样式写回失败：kind/chapters required
```

同时反馈两件事：

1. 「已经添加过题目，刷新页面之后消失」（作业纸设计、班级整班预览里也看不到新题），
   但「从引擎重载题库」能看到这些题；
2. 点写回之后，作业纸上随题目插入的图片不再正常显示。

## 1. 根因

### 1.1 `kind/chapters required` = 两端结构不一致（不是"没传参数"）

| 端 | 章节容器结构 |
|---|---|
| PWA store（`app/src/lib/kb.ts`） | `book.chapters = [{ name, rows }, ...]`（**数组**） |
| 引擎契约（`kb_io.write_chapters_preserving` / CLI `assist kb write`） | `{ "<sheet>": [条目, ...] }`（**对象**） |

`serve.POST /kb/write` 的校验是
`not isinstance(chapters, dict)` → 前端传来的数组一律被拒 400，
错误文案却写着「kind/chapters required」，把"形状不对"说成"缺参数"，
排查方向从一开始就是错的。

### 1.2 拒绝之后**仍然落盘**，用丢样式的方式覆盖教师文件

旧 `saveKind()` 把引擎失败拼进**成功**文案尾巴（就是那句
"…；引擎样式写回失败：…"），然后继续走 SheetJS 纯数据通道
（File System Access 原地写 / 下载）。后果：

- xlsx 的字体、边框、列宽、单元格批注被抹掉（SheetJS 社区版不写样式）——
  这正是"写回之后排版/题图显示不对"的直接来源：题图本身存在 `kb/fig/`，
  `img_path` 仍是 `fig/xxx.png`，但教师手工调好的图片所在列宽/行高/合并格没了，
  打印与预览的图框随之塌陷；
- 教师以为"样式保住了，只是小问题"，实际主数据已被纯数据副本替换。

### 1.3 "刷新后题目消失 / 引擎重载又出现"

三条路径叠加，都是"改了内存、没改浏览器本地缓存"：

1. `persist()` 写 localStorage 失败时**完全静默**（配额超限在带图题库里很常见；
   题图 base64 也存在另一个 localStorage key，同样静默失败）；
2. `KbEditorView.reloadFromEngine()` 调 `adoptEngineKb()` 后**漏了 persist**
   （D170 把持久化下放给调用方，但调用方没接）→ 重载出来的题刷新即回滚；
3. `addChapter()` / `removeChapter` 只改内存，同样没 persist；
4. 写回成功后没有刷新本地缓存，本地缓存仍是旧快照。

于是典型现场是：题已经（经由降级写回）进了磁盘 xlsx → 刷新页面看到的是旧缓存 →
点「从引擎重载题库」又看到题 → 再刷新又没了。

### 1.4 "写回之后题图不显示"

`kb_io.read_xlsx()` 为了出图方便，会把存在的 `img_path` **解析成绝对路径**
（`<ws>/kb/fig/a.png`）。而 PWA 的 `/kb/full` 重载拿到的正是这份绝对路径，
一旦再经 `/kb/write`（或 `apply_related` 的读→写往返）落盘，xlsx 里的
`img_path` 就被永久改成机器绝对路径：

- 换机器 / 移动 workspace / 导出 zip 后题图全部失效；
- Windows 绝对路径是反斜杠分隔，PWA 里 `imgPath.split('/').pop()` 拿不到
  basename → 命中不了本浏览器题图库（`figAssets` 按 basename 索引）→ 作业纸只剩占位框。

此外，题图入库 `persistFigAsset()` 在 localStorage 配额超限时也静默失败：
内存里有图、打印/预览当时正常，**刷新后图就没了**（作业纸变成占位框）。

## 2. 修复

### 2.1 引擎：两种形状都接受（单一归一处）

新增 `files/kb_io.normalize_chapters(chapters, kind=...)`：

- `{sheet: [条目]}`（CLI/AI agent 契约，原样通过，逐键校验值为数组）；
- `[{name, rows}]`（PWA 内存形状；别名 `chap/sheet/title`、`items` 一并接受）；
- 其它类型/缺字段 → `ValueError`，文案指明**具体是哪一章、错在哪**。

接入点：

- `serve.POST /kb/write`：先 `normalize_chapters`，再 `write_chapters_preserving`；
  `kind` 非法、chapters 形状非法各自返回独立 400 文案（不再共用
  "kind/chapters required"）；成功响应新增 `chapters`/`rows` 计数，并记 info 日志；
- `CLI assist kb write --kind`：同样走 `normalize_chapters`（PWA/CLI 同口径，
  见 D137 parity 原则）。

### 2.2 引擎：`write_chapters_preserving` 绝不把绝对 `img_path` 写回

新增 `_kb_relative_img_path(v, kb_dir)`，写盘前把所有绝对路径折回 `<kb>/` 相对路径
（仍在 kb 内 → 相对 posix 路径；已不在 kb 下 → `fig/<basename>`）。
这一层保护的是**所有**调用方：PWA `/kb/write`、CLI `kb write`、以及
`apply_related` 的 read→write 往返（此前每次 AI 知识点标注都会把题图路径污染成绝对路径）。

顺手修掉：首次写回（xlsx 尚不存在）时表头会整体右移一列（空表 `ws.max_column==1`
被误当成"已有 1 列"），现从 A 列开始写。

### 2.3 PWA：题图路径归一 + 落盘失败可见

- `lib/kb.ts` 新增 `imgBasename()`（兼容 `/` 与 `\`）与 `kbRelativeImgPath()`
  （绝对路径 → `<kb>/` 相对路径，幂等）；
- `adoptEngineKb()` 重载时即把 `img_path` 折回相对路径（表格里不再出现机器路径）；
- `sheetHtml.figHtml` / `answerHtml.figHtml` / `KbEditorView.figThumb` 统一用
  `imgBasename()` 查 `figAssets`（Windows 反斜杠路径也能命中）；
- `persistFigAssets()` 返回是否成功、失败记入 `settings.figPersistError`；
  `uploadFig()` 据此在状态里告警（不再谎报"已入库"）；
- `kb.persist()` 失败记入 `kb.persistError`，题库编辑器顶部红框常驻提示；
- `persist()` / 写回成功后均刷新本地缓存；
- `reloadFromEngine()`、`addChapter()`、`removeChapter` 补齐 persist；
- 新增章的名净化与下拉绑定用同一个名字（此前非法字符时选不中）。

### 2.4 PWA：发送前把数组规范成 dict（兼容现场旧引擎）

`engineClient.canonicalChaptersForWrite()` 把 `[{name, rows}]` 转成 `{sheet:[条目]}`
再 POST —— 现场安装的引擎可能还是旧包（只认 dict），转一道即可立刻恢复样式写回；
新引擎的 `normalize_chapters` 再兜一层，CLI/直接调 API 的调用方同样兼容。

### 2.5 PWA：区分"引擎没连上"与"引擎明确拒绝"

`engineClient.writeKbViaEngine()` 现在返回 `{path, chapters, rows}`，
抛出的错误带 `network` / `status` 标记，并提供 `isEngineNetworkError(e)`：

| 情况 | 判定 | `saveKind` 行为 |
|---|---|---|
| fetch reject / 超时 / 断网 | `network=true` | 允许降级 FSA/下载（D11），文案写明「⚠ 引擎无响应…会丢失 xlsx 样式」 |
| HTTP 4xx/5xx + error | `network=false` | **不落盘**，直接返回 `❌ 引擎写回被拒绝：<引擎原文>`，说明数据仍在内存、样式未被覆盖 |
| 200 ok | — | 成功，回报「N 章 / M 题」 |

另外：`settings.engineOnline` 为假时先补一次 `pingEngine()`，避免 onMounted
那次握手早已过时（引擎后来才起/刚重启）而白走纯数据通道。

`KbEditorView.saveOrExport()` 失败时除状态行外再 `window.alert`，
不再让一句尾巴文案被教师当成成功。

## 3. 验收

自动化：

- 引擎 `tests/test_d247_kb_write_chapters_shape.py`（17 例）：
  数组形状写回成功且内容正确、字典形状仍可用、坏输入给出具体原因、
  非法 sheet 名可读报错、空数组语义、写前 `.history` 快照内容确为旧值、
  绝对 `img_path` 写回时折回相对路径、首次写回表头从 A 列开始、CLI 同口径；
- PWA `npm run selfcheck:d247`：错误分类（网络 vs 拒绝）、
  引擎拒绝时不得导出/覆盖、无响应时照常降级并写明丢样式、
  发送前规范成 dict、`img_path` 往返归一（含 Windows 反斜杠）、
  持久化/题图配额失败可见、重载/加章/删章后确实 persist、
  源码层不再出现「引擎样式写回失败」拼进成功文案；
- `vue-tsc -b` 0 err；`pytest engine/tests` 仅剩改动前既有失败
  （test_d218 / test_d87 make_pdf / test_grading，与本议题无关）。

现场复核（需教师配合）：

| # | 场景 | 期望 |
|---|---|---|
| 1 | 引擎在线点「写回 problems.xlsx」 | 文案为「已通过引擎样式保留写回 …（N 章 / M 题）」，**不再有**红色尾巴 |
| 2 | 打开 workspace 里的 problems.xlsx | 字体/边框/列宽/批注仍在；新增题在对应 sheet |
| 3 | 刷新页面 | 新增题仍在（若仍消失＝localStorage 写入失败，看第 4 项） |
| 4 | 题库很大/带多图 | 若浏览器配额满，页顶应出现红色提示（不再静默丢） |
| 5 | 停掉引擎再点写回 | 明确提示「引擎无响应…会丢失 xlsx 样式」并照常导出 |
| 6 | 写回后打开 xlsx 看 img_path | 仍是 `fig/xxx.png` 相对路径，不是 `C:\...` / `/home/...` |
| 7 | 从引擎重载题库后刷新 | 重载到的题仍在（不再回滚到旧缓存） |
