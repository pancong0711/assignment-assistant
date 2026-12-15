# D248：题库切页丢题 + 作业纸题图不显示（代码审计与修复）

> 日期：2026-12-15
> 状态：已完成
> 关联：D247（样式写回/数组形状）、D170（重载防卡顿）、D82/D223/D224（题图链路）

## 0. 教师现象

1. 「载入引擎题库」后，点「作业纸设计」，再点回「题库编辑器」——
   刚刚载入的题目又都消失了；
2. 「作业纸设计」里题目的图片不显示：题目原本就在题库里、磁盘 `kb/fig/` 也有图，
   载入引擎题库后预览只剩占位框。

## 1. 审计结论

### 1.1 🔴 P0 切回题库编辑器丢题：`restorePersisted()` 无条件覆盖内存

`KbEditorView.vue`：

```ts
onMounted(() => {
  ...
  if (kb.restorePersisted()) {     // ← 每次挂载都执行
    pickChapter(true)
  }
})
```

`stores/kb.ts`：

```ts
restorePersisted(): boolean {
  const raw = localStorage.getItem(LS_KEY)
  ...
  this.books = books            // ← 直接用 localStorage 旧快照覆盖内存
}
```

而页面切换（`<component :is="activeTab.component">`）会让 `KbEditorView` 卸载再挂载，
所以每次切回来都会执行一次「旧快照覆盖内存」。触发条件：

- `reloadFromEngine()` 走的是 `persistDebounced(400ms)`：400ms 内切页 / 防抖还没落盘
  → localStorage 仍是旧快照 → 切回来立刻被冲掉；
- 题库较大或带图时 `persist()` 触发 `localStorage` 配额失败 → 新数据永远进不了
  快照，旧快照一直留在那里 → **必现**；
- 同一路径还会吞掉任何尚未落盘的编辑（单元格 `persistDebounced`）。

同一段代码还有第二个 bug：当 localStorage 为空/不可用时 `restorePersisted()`
返回 `false`，`pickChapter()` 不执行 → `activeChap` 保持 `''` →
`visibleRows` 为空 → 即使 `kb.hasData` 为真，表格也是一行都不显示。

### 1.2 🟠 P1 作业纸题图不显示：三处叠加

1. **引擎 `read_xlsx` 把题图解析成绝对路径**（`<ws>/kb/fig/a.png`），
   PWA 直接拿来渲染时 Windows 反斜杠路径 `split('/').pop()` 取不到 basename，
   查不到 `figAssets` → 占位框（D247 已修 `imgBasename` / `kbRelativeImgPath`，
   本次把 `readKbXlsx` 读入路径也补上归一，避免历史被写坏的 xlsx 再带进内存）；
2. **`SheetPreviewSection` 的 `liveKey` 没包含题图素材**：
   题图素材是异步入库的（启动后 `restoreWorkspace()` 扫描 `kb/fig`、
   或在题库编辑器上传后切页），`liveKey` 只含 `wmAssets` →
   素材到位后 `liveHtml` 不会重建 → 实时预览永远停在占位框；
3. **素材入库按每张图整包写一次 localStorage**（`persistFigAsset` 链路）：
   `loadWorkspaceKbFiles` 每张图调用一次 → O(n²) 序列化，且中途配额失败会留下
   半套素材（内存有、刷新没）。

### 1.3 🟠 P1 启动时 FSA 异步扫描可能覆盖刚载入的引擎题库

`App.vue onMounted` → `restoreWorkspace()` → `loadWorkspaceKbFiles()` 异步读盘并
直接 `this.books[kind] = ...` + `this.persist()`；若读盘期间用户点了
「从引擎重载题库」，慢速扫描完成后会把引擎数据覆盖回盘上的旧 xlsx。

### 1.4 其它

- `reloadFromEngine()` 从未把 `reloadBusy` 置 true（按钮不会显示“重载中…”）；
- `loadWorkspaceKbFiles` 每次扫描都重新 `FileReader` 全部题图（即使已入库）。

## 2. 修复

| 文件 | 改动 |
|---|---|
| `app/src/views/KbEditorView.vue` | 挂载不再调用 `restorePersisted()`，改为 `if (kb.hasData) pickChapter(true)`；`onUnmounted` 调 `kb.flushPersist()`；`reloadFromEngine` 正确维护 `reloadBusy` |
| `app/src/stores/kb.ts` | `restorePersisted(force=false)`：默认**只在内存为空时**恢复；新增 `flushPersist()`；新增 `dataRev` 代际号；`loadWorkspaceKbFiles(dir,{guard})` 先读完再应用、守卫命中时放弃覆盖（但题图扫描继续）；题图改批量入库；`adoptEngineKb/loadXlsx*/loadDemo/clearAll` 自增 `dataRev` |
| `app/src/lib/kbXlsx.ts` | 读 xlsx 时 `img_path` 走 `kbRelativeImgPath` 归一（清掉历史机器绝对路径） |
| `app/src/components/SheetPreviewSection.vue` | `liveKey` 增加 `settings.figAssetsRev`、`settings.wmStyles`（用版本号而非整包 base64，避免每次按键序列化数 MB） |
| `app/src/stores/settings.ts` | 新增 `figAssetsRev` 与 `ingestFigAssets(batch)`（内容一致跳过、只写一次、版本号 +1） |

## 3. 验收

自动化（`app/tests/selfcheck-d248-kb-tabswitch-fig.mjs`，已接入 `npm run selfcheck`）：

- 旧 localStorage 快照（1 题）+ `adoptEngineKb`（2 题）+ `persistDebounced`，
  再调用 `restorePersisted()` → **仍为 2 题**（旧代码变为 1 题）；`force=true` 才允许恢复；
- `flushPersist()` 立刻把挂起的防抖写入落盘；
- 引擎绝对路径（POSIX + Windows 反斜杠）→ `fig/a.png`；`readKbXlsx` 读入同样归一；
- `expandPadItems` + `stringifySheetHtml`：`figAssets` 命中 basename → `<img class="q-img">`，
  未命中 → `q-img-ph` 占位；
- `ingestFigAssets` 批量入库幂等、版本号只递增一次；
- 源码契约：挂载不再调 `restorePersisted()`、`hasData` 时选章、`onUnmounted` flush、
  `dataRev` 守卫、`liveKey` 含 `figAssetsRev`、`kbXlsx` 归一。

回归：`vue-tsc -b` 0 err、`npm run build` 通过；D100/D111/D170/D221/D223/D224/D225/D226/
D247/D248 自检全绿；引擎 `pytest` 仍只有改动前既有失败（d218 / d87 make_pdf / grading）。

现场复核：

| # | 操作 | 期望 |
|---|---|---|
| 1 | 从引擎重载题库 → 作业纸设计 → 回题库编辑器 | 题目仍在（不再回滚旧快照） |
| 2 | 作业纸设计看带图题 | 图正常显示；素材异步到位后自动刷新（无需改别的） |
| 3 | 刷新页面 | 仍能看到题与图（配额不足时页顶有红色提示，不再静默丢） |
| 4 | 打开历史被写坏绝对路径的 xlsx | 编辑器里显示 `fig/xxx.png`；写回后 xlsx 也是相对路径 |
