<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { KB_KINDS, KB_KIND_LABELS, imgBasename, type KbKind } from '../lib/kb'
import { useKbStore, getKbDirHandle } from '../stores/kb'
import { createRowKeyer } from '../lib/stableRowKey'
import { listDirEntryNames } from '../lib/fsAccess'
import { looksLikeKbDir, nestedKbWarning } from '../lib/kbLayout'
import { detectCapabilities, fsWriteHint, writeFileInDir } from '../lib/fsAccess'
import { useSettingsStore } from '../stores/settings'
import { fetchKbSolutions, mutateKbSolution, type SolutionVersion,
  fetchKbRelated, applyKbRelated, type RelatedDoc } from '../lib/engineClient'
import { renderMathIn, KATEX_DONE_ATTR } from '../lib/katexRender'
import { fetchKbFull } from '../lib/engineClient'
import { renderRich } from '../lib/richdoc'

const kb = useKbStore()

/** D162：从引擎重载题库（把 AI 标注写回的 related 拉回前端表格）。 */
async function reloadFromEngine() {
  reloadBusy.value = true
  try {
    const r = await fetchKbFull(settings.engineUrl, settings.engineToken)
    if (!r?.ok || !r.kb) { status.value = `读取失败：${r?.error || '引擎未返回题库'}`; return }
    const n = kb.adoptEngineKb(r.kb)
    // D247：adoptEngineKb 只换内存（D170 防卡顿设计），持久化由其调用方负责。
    kb.persistDebounced()
    status.value = `已从引擎重载题库：${n} 道题（含知识点标注；正写入浏览器本地缓存）`
  } catch (e) {
    status.value = `重载失败：${String((e as Error).message || e)}（引擎在线吗？）`
  } finally {
    reloadBusy.value = false
  }
}
const settings = useSettingsStore()
const status = ref('')
/** D170-T2: reload progress flag (avoid "clicked but nothing happened") */
const reloadBusy = ref(false)
const caps = detectCapabilities()
const writeHint = fsWriteHint()

/* ---------- D89-N4：solution 多版本预览/管理（预览键 → 弹窗） ----------
 * 表格 solution 单元格不再直接编辑，改为「预览键」：
 * 弹窗上半显示题目（content + 题图），下半显示答案版本列表（勾选查看 + 置顶）；
 * 版本库经引擎 /kb/solutions/<qid>；引擎离线时仅显示 xlsx 里的 solution 旧列。 */
const solOpen = ref(false)
const solQid = ref('')
const solContent = ref('')
const solKb = ref('')
const solChap = ref('')
const solFallback = ref('')          // xlsx solution 列（旧数据）
const solVersions = ref<SolutionVersion[]>([])
const solPick = ref('')              // 当前勾选查看的版本 id
const solBusy = ref(false)
const solMsg = ref('')
const solOnline = ref(false)

const solShown = computed<SolutionVersion | null>(() => {
  if (solPick.value) return solVersions.value.find((v) => v.id === solPick.value) || null
  return solVersions.value.find((v) => v.pinned) || solVersions.value[solVersions.value.length - 1] || null
})

/* ---------- D166：知识点预览（与参考答案预览同构） ----------
 * 权威数据在 `kb/knowledge-meta.json`（版本 + 来源 + 词表命中），
 * xlsx `related` 列只是速查。弹窗可看历史版本、词表命中，并可编辑后写回（追加版本）。 */
const relOpen = ref(false)
const relQid = ref('')
const relContent = ref('')
const relDoc = ref<RelatedDoc | null>(null)
const relBusy = ref(false)
const relMsg = ref('')
const relDraft = ref('')
const relEditing = ref(false)

async function openRelated(row: { id: string; content: string; related: string }) {
  relOpen.value = true
  relQid.value = row.id
  relContent.value = row.content
  relDoc.value = null
  relDraft.value = row.related || ''
  relEditing.value = false
  relMsg.value = ''
  relBusy.value = true
  try {
    const r = await fetchKbRelated(settings.engineUrl, settings.engineToken, row.id, {
      kb: activeKind.value, chap: activeChap.value, fallback: row.related || '',
    })
    relDoc.value = r
    relDraft.value = (r.terms || []).join('，') || row.related || ''
  } catch (e) {
    relMsg.value = `读取失败：${String((e as Error).message || e)}`
  } finally { relBusy.value = false }
}

function closeRelated() {
  relOpen.value = false
  relDoc.value = null
  relEditing.value = false
  relMsg.value = ''
}

async function saveRelated() {
  if (!relQid.value) return
  relBusy.value = true
  relMsg.value = ''
  try {
    const terms = relDraft.value
      .split(/[，,;；、/|]+/).map((t) => t.trim()).filter(Boolean)
    const r = await applyKbRelated(settings.engineUrl, settings.engineToken, {
      kb: activeKind.value, chap: activeChap.value, qid: relQid.value,
      terms, source: 'human', note: 'PWA 编辑',
    })
    if (!r?.ok) { relMsg.value = `❌ ${r?.error || '保存失败'}`; return }
    relMsg.value = '✅ 已保存为新版本（自动快照，可回退）'
    relEditing.value = false
    // 同步到表格里的 related 列，并刷新弹窗
    const row = kb.book(activeKind.value).chapters
      .find((c) => c.name === activeChap.value)?.rows.find((x) => x.id === relQid.value)
    if (row) { row.related = terms.join(','); kb.touch(); kb.persist() }
    const fresh = await fetchKbRelated(settings.engineUrl, settings.engineToken, relQid.value,
                                       { kb: activeKind.value, chap: activeChap.value })
    relDoc.value = fresh
  } catch (e) {
    relMsg.value = `保存失败：${String((e as Error).message || e)}`
  } finally { relBusy.value = false }
}

async function openSolution(row: { id: string; content: string; solution: string }) {
  solOpen.value = true
  solQid.value = row.id
  solContent.value = row.content
  solFallback.value = row.solution || ''
  solVersions.value = []
  solPick.value = ''
  solMsg.value = ''
  solBusy.value = true
  // D110：先给作用域兜底（当前 kind/章节），再取版本库 —— 跨章同号必须带作用域，
  // 否则每个章节的 c1 都会读到同一份答案。
  solKb.value = activeKind.value
  solChap.value = activeChap.value
  const doc = await fetchKbSolutions(settings.engineUrl, settings.engineToken, row.id,
    { kb: activeKind.value, chap: activeChap.value })
  solVersions.value = doc.versions ?? []
  solOnline.value = !!doc.versions
  solKb.value = doc.kb || activeKind.value
  solChap.value = doc.chap || activeChap.value
  solBusy.value = false
}
function closeSolution() { solOpen.value = false }

/* ---------- D101：弹窗内的 LaTeX 渲染（题干 + 当前答案） ----------
 * 与打印模板同一套定界符（$..$ / $$..$$ / \(..\) / \[..\]）；切换版本或追加/置顶后
 * 内容变化需重渲染（先清 data-katex-done 标记再渲染，避免旧 DOM 叠加）。 */
const solContentEl = ref<HTMLElement | null>(null)
// D105：源码编辑（Markdown + HTML 白名单）→ 保存为新版本
const solEditing = ref(false)
const solDraft = ref('')
const solPreviewEl = ref<HTMLElement | null>(null)

/** 进入编辑：以当前选中版本（或旧列）为草稿。 */
function beginEdit() {
  solDraft.value = String(solShown.value?.text ?? solFallback.value ?? '')
  solEditing.value = true
  void nextTick(() => renderDraft())
}
function cancelEdit() { solEditing.value = false; solDraft.value = '' }

/** 渲染草稿预览（md+html → 安全 HTML + KaTeX）。 */
async function renderDraft() {
  await nextTick()
  const el = solPreviewEl.value
  if (!el) return
  el.innerHTML = renderRich(solDraft.value) || `<span class="hint">（空）</span>`
  el.removeAttribute(KATEX_DONE_ATTR)
  await renderMathIn(el, true)
}

/** 保存草稿为新版本（追加，不覆盖）；pin=true 则同时置顶。 */
async function saveDraft(pin: boolean) {
  const text = solDraft.value.trim()
  if (!text) { solMsg.value = '内容为空，未保存'; return }
  solBusy.value = true
  const r = await mutateKbSolution(settings.engineUrl, settings.engineToken, {
    action: 'add', qid: solQid.value, text, source: 'human',
    kb: solKb.value, chap: solChap.value,
  })
  solBusy.value = false
  if (!r.ok || !r.solutions) { solMsg.value = r.error || '保存失败（引擎离线）'; return }
  solVersions.value = r.solutions.versions ?? []
  const added = r.added
  if (pin && added) {
    const rp = await mutateKbSolution(settings.engineUrl, settings.engineToken,
      { action: 'pin', qid: solQid.value, version: added.id,
        kb: solKb.value, chap: solChap.value })
    if (rp.ok && rp.solutions) solVersions.value = rp.solutions.versions ?? []
  }
  solEditing.value = false
  solDraft.value = ''
  solMsg.value = pin ? '已保存为新版本并置顶（text_plain 摘要已同步）' : '已保存为新版本（未置顶）'
  void kb.bumpSolutions()
}
const solTextEl = ref<HTMLElement | null>(null)

async function renderSolutionMath() {
  await nextTick()
  for (const el of [solContentEl.value, solTextEl.value]) {
    if (!el) continue
    el.removeAttribute(KATEX_DONE_ATTR)
    await renderMathIn(el, true)
  }
}

// 弹窗打开、版本切换（solPick）、版本列表变化（追加/置顶/删除）→ 重渲染
watch([solOpen, solPick, () => solVersions.value.map((v) => `${v.id}:${v.pinned ? 1 : 0}`).join(',')],
  () => { if (solOpen.value) void renderSolutionMath() })

async function solAdd(fromXlsx: boolean) {
  if (!solQid.value) return
  const text = fromXlsx ? solFallback.value : (solShown.value?.text ?? '')
  if (!text.trim()) { solMsg.value = '无内容可追加'; return }
  solBusy.value = true
  const r = await mutateKbSolution(settings.engineUrl, settings.engineToken, {
    action: 'add', qid: solQid.value, text, source: 'human',
    kb: solKb.value, chap: solChap.value,
  })
  solBusy.value = false
  if (r.ok && r.solutions) {
    solVersions.value = r.solutions.versions ?? []
    solMsg.value = '已追加一版（未覆盖原答案）'
    void kb.bumpSolutions()      // D100-T8：作业纸预览/表格摘要立即跟随
  } else solMsg.value = r.error || '引擎离线：版本库仅在引擎在线时写入'
}
async function solPin(v: SolutionVersion) {
  solBusy.value = true
  const r = await mutateKbSolution(settings.engineUrl, settings.engineToken,
    { action: 'pin', qid: solQid.value, version: v.id,
      kb: solKb.value, chap: solChap.value })
  solBusy.value = false
  if (r.ok && r.solutions) {
    solVersions.value = r.solutions.versions ?? []
    solMsg.value = `已置顶 ${v.id}`
    void kb.bumpSolutions()      // D100-T8：作业纸预览立即用新置顶版
  } else solMsg.value = r.error || '置顶失败（引擎离线）'
}
async function solRm(v: SolutionVersion) {
  solBusy.value = true
  const r = await mutateKbSolution(settings.engineUrl, settings.engineToken,
    { action: 'rm', qid: solQid.value, version: v.id,
      kb: solKb.value, chap: solChap.value })
  solBusy.value = false
  if (r.ok && r.solutions) {
    solVersions.value = r.solutions.versions ?? []
    if (solPick.value === v.id) solPick.value = ''
    solMsg.value = `已删除 ${v.id}`
    void kb.bumpSolutions()      // D100-T8
  } else solMsg.value = r.error || '删除失败（引擎离线）'
}
/** D100-T8：solution 单元格摘要/徽标 = **生效答案**（版本库置顶/最新版 → 回落 xlsx 列）。
 *  xlsx `solution` 列只做 fallback，因此这里不再显示误导性的"空"（除非两处都空）。
 *  性能：一次遍历预计算（每行 1 次解析），模板只读结果——避免行内重复解析。 */
interface SolCellView { text: string; full: string; badge: string; hasVersions: boolean }
const solCells = computed<Record<string, SolCellView>>(() => {
  void kb.solutionsRev                       // 索引刷新 → 重新计算
  const out: Record<string, SolCellView> = {}
  for (const r of visibleRows.value) {
    const eff = kb.effectiveSolution(String(r.id), r.solution || '',
      { kb: activeKind.value, chap: activeChap.value })
    const full = String(eff.text || '')
    const ver = String(eff.version || '')
    const who = eff.source === 'ai' ? 'AI' : (eff.source ? '人工' : '')
    let badge = ''
    if (full.trim()) {
      if (eff.from === 'pinned') badge = `${who}${ver ? ' ' + ver : ''} ★`
      else if (eff.from === 'latest') badge = `${who}${ver ? ' ' + ver : ''}（未置顶）`
      else badge = eff.from === 'fallback' ? 'xlsx 旧列' : ''
    }
    out[String(r.id)] = {
      text: full ? `${full.slice(0, 14)}${full.length > 14 ? '…' : ''}` : '（空）',
      full: full || String(r.solution || ''),
      badge,
      hasVersions: !!kb.solutionOf(String(r.id), { kb: activeKind.value, chap: activeChap.value }),
    }
  }
  return out
})
/** 单行视图（模板用；缺省回落 xlsx 列，保证不抛错）。 */
function solCell(r: { id: string; solution: string }): SolCellView {
  return solCells.value[String(r.id)] ?? {
    text: (r.solution || '').slice(0, 14) || '（空）', full: r.solution || '', badge: '', hasVersions: false,
  }
}

/* ---------- B3/D46-5：题图上传（kb/fig 素材库，水印 wmAssets 同模式） ----------
 * 行内 📷 按钮 → 选图片 → dataURL 存 settings.figAssets[basename]（预览即时显真图）；
 * 同时把 img_path 写入该行（缺省 fig/<文件名>）；已连接 workspace kb 目录时
 * 尽力写回 <dir>/kb/fig/<文件名>（引擎 CLI 通道 base64 内嵌即可用真图）。 */
/** D224：题图缩略图刷新计数。
 *  同一文件名被覆盖（重新上传同名图）时，`img_path` 不变但数据变了；
 *  `<img :src>` 的值若完全相同不会重绘 —— 用该计数参与 :key 强制刷新。 */
const figRev = ref(0)

/** D224：选图（可重复更换；支持清空）。
 *  加固点（现场“选图似乎还有问题”）：
 *   1. input 必须挂到 DOM 再 click()（部分浏览器对游离 input 不弹窗/不触发 change）；
 *   2. 支持取消（oncancel）与超时兜底，避免 Promise 永久挂起导致按钮“没反应”；
 *   3. 存图后校验确实进了 figAssets，否则明确报错（localStorage 配额等）；
 *   4. 无条件替换 img_path + figRev++ 强制刷新缩略图。
 */
async function uploadFig(row: { id: string; content: string; img_path: string; page: string; related: string; type: string; solution: string; note: string }) {
  const file = await new Promise<File | null>((res) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'image/*'
    input.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0'
    document.body.appendChild(input)
    let done = false
    const finish = (f: File | null) => {
      if (done) return
      done = true
      try { input.remove() } catch { /* noop */ }
      res(f)
    }
    input.onchange = () => finish(input.files?.[0] ?? null)
    // Chrome 113+：用户取消时触发 cancel（老浏览器靠下面的超时兜底）
    ;(input as any).oncancel = () => finish(null)
    const timer = window.setTimeout(() => finish(input.files?.[0] ?? null), 120000)
    const oldFinish = finish
    // 包装一次，保证清理 timer
    const wrapped = (f: File | null) => { window.clearTimeout(timer); oldFinish(f) }
    input.onchange = () => wrapped(input.files?.[0] ?? null)
    ;(input as any).oncancel = () => wrapped(null)
    input.click()
  })
  if (!file) { status.value = '已取消选择图片（未做任何修改）。'; return }
  const reader = new FileReader()
  const dataUrl = await new Promise<string>((res) => { reader.onload = () => res(String(reader.result ?? '')); reader.readAsDataURL(file) })
  if (!dataUrl.startsWith('data:image')) { status.value = '不是有效的图片文件。'; return }
  settings.persistFigAsset(file.name, dataUrl)
  // D224/D247：写入后立即校验（内存 + 落盘）。base64 图片很容易顶爆 localStorage quota；
  // 旧实现在配额失败时仍然报"已入库"，刷新后题图就没了（作业纸只剩占位框）。
  if (!settings.figAssets[file.name]) {
    status.value = `❌ 图片未能存入浏览器（${file.name}）：可能是 localStorage 配额不足，请压缩图片后重试。`
    return
  }
  const figSaved = !settings.figPersistError
  // D223：**始终替换**该行的 img_path（旧实现只在空路径时赋值 → 换图无效）。
  const prev = String(row.img_path || '')
  row.img_path = `fig/${file.name}`
  figRev.value += 1
  kb.touch(); kb.persist()
  // 尽力写回 workspace（FSA 可用时）；失败不影响浏览器内预览
  let wrote = ''
  const dir = getKbDirHandle()
  if (dir) {
    try {
      // D223：按连接目录自动决定 kb 前缀（连 kb 目录时不再写成 kb/kb/fig）
      const { listDirEntryNames } = await import('../lib/fsAccess')
      const { resolveKbDirPrefix } = await import('../lib/kbLayout')
      const prefix = resolveKbDirPrefix(kb.fsDirName, await listDirEntryNames(dir))
      const rel = `${prefix ? prefix + '/' : ''}fig/${file.name}`
      await writeFileInDir(dir, rel, dataUrlToBlob(dataUrl))
      wrote = '｜已写回 ' + rel + '（引擎 CLI 出图可用）'
    } catch { wrote = '｜⚠ 写回 fig/ 失败（仅本浏览器预览生效）' }
  } else {
    wrote = '｜未连接 kb 目录：图片仅存本浏览器预览；教师可手动把图放到 workspace 的 kb/fig/ 后由引擎内嵌'
  }
  // D224：状态里带上“缩略图是否命中”，下次反馈问题时可直接判断是存图还是渲染问题
  const hit = !!figThumb(row.img_path)
  const persistWarn = figSaved ? '' : `｜⚠ ${settings.figPersistError}`
  status.value = `题图 ${file.name} 已入库（img_path=${row.img_path}`
    + (prev && prev !== row.img_path ? `；原 ${prev} 已替换` : '')
    + `；缩略图${hit ? '已刷新' : '未命中（请检查文件名/素材库）'}）${wrote}${persistWarn}`
}

function dataUrlToBlob(dataUrl: string): Blob {
  const m = /^data:([^;,]+);base64,(.+)$/s.exec(dataUrl)
  if (!m) return new Blob([])
  const bin = atob(m[2])
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0))
  return new Blob([bytes], { type: m[1] })
}

/** D224：清除该行题图（只清 img_path，不删除素材文件，便于误删后重新选）。 */
function clearFig(row: { img_path: string }) {
  if (!row.img_path) return
  row.img_path = ''
  figRev.value += 1
  kb.touch(); kb.persistDebounced()
  status.value = '已清除该行题图（素材文件仍保留，可重新选择）'
}

function figThumb(imgPath: string): string {
  if (!imgPath) return ''
  // D247：用共享 basename（兼容 `/` 与 `\`），避免绝对/Windows 路径查不到素材
  return settings.figAssets[imgBasename(imgPath)] ?? ''
}

const activeKind = ref<KbKind>('problems')
const activeChap = ref('')
const filter = ref('')

onMounted(() => {
  // B4：提前探测引擎在线状态，保证第一次「保存」就有机会走样式保留写回。
  void settings.pingEngine()
  // D100-T8：拉一次生效答案索引（引擎离线 → 静默回落 xlsx solution 列）
  void kb.bumpSolutions()
  // D248：**不再**在挂载时调用 restorePersisted()（不加前缀，避免被契约自检误判为真实调用）。
  // 题库 store 在创建时已经从 localStorage 恢复过；这里再读一次会把内存中
  // 更新过的数据（从引擎重载、刚编辑但尚未落盘）用旧快照覆盖 ——
  // 这就是「载入引擎题库 → 作业纸设计 → 回题库编辑器，题目消失」的根因。
  // 挂载只负责把当前章的选中态对齐到已有数据（hasData 为假时也不应清空选择）。
  if (kb.hasData) pickChapter(true)
})

// D248：离开题库编辑器时把挂起的防抖写入立刻落盘（切页/关闭前不丢最近编辑）。
onUnmounted(() => {
  kb.flushPersist()
})

function pickChapter(keepCurrent = false) {
  const chapters = kb.book(activeKind.value).chapters
  if (chapters.length === 0) { activeChap.value = ''; return }
  const keep = keepCurrent && chapters.some((c) => c.name === activeChap.value)
  activeChap.value = keep ? activeChap.value : chapters[0].name
}

function switchKind() {
  pickChapter()
}

/** D220：行对象的稳定 key（实现见 lib/stableRowKey.ts，便于单测）。 */
const rowKey = createRowKeyer()

const visibleRows = computed(() => {
  const chap = kb.book(activeKind.value).chapters.find((c) => c.name === activeChap.value)
  if (!chap) return []
  const f = filter.value.trim()
  if (!f) return chap.rows
  return chap.rows.filter(
    (r) => Object.values(r).map(String).some((v) => v.toLowerCase().includes(f.toLowerCase())),
  )
})

function selectXlsx(ev: Event) {
  const input = ev.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  void kb.loadXlsxFile(file).then((r) => {
    status.value = r.message
    activeKind.value = kb.book(activeKind.value).chapters.length ? activeKind.value : KB_KINDS[0]
    pickChapter()
  })
}

function connectWorkspace() {
  void kb.connectWorkspaceDir().then(async (ok) => {
    if (ok) {
      const h = getKbDirHandle()
      if (!h) { status.value = '连接目录成功，但句柄过期，请重试。'; return }
      // D221：识别连的是 workspace 根 还是 kb 目录本身；并检测历史误写的 kb/kb
      const names = await listDirEntryNames(h)
      const isKbDir = looksLikeKbDir(h.name, names)
      let nested = false
      try {
        const kbSub = await h.getDirectoryHandle('kb')
        await kbSub.getDirectoryHandle('kb')
        nested = true
      } catch { /* 不存在属正常 */ }
      const where = isKbDir
        ? `已连接目录 ${h.name}（识别为 <b>kb 目录</b>，写回 <目录>/<kind>.xlsx）`
        : `已连接目录 ${h.name}（识别为 <b>workspace 根</b>，写回 <目录>/kb/<kind>.xlsx）`
      const warn = nestedKbWarning(nested, isKbDir ? 'kb-dir' : 'workspace')
      status.value = where + (warn ? `\n⚠ ${warn}` : '')
    } else {
      status.value = caps.full ? '已取消选择目录。' : (caps.insecure ? writeHint : caps.browserHint)
    }
  })
}

function saveOrExport(kind: KbKind) {
  status.value = `正在写回 ${kind}.xlsx…`
  void kb.saveKind(kind).then((msg) => {
    // D247：写回失败（❌）不再一闪而过——除状态行外再弹一次，
    // 教师过去看到的「已写回 + 一句尾巴」正是被这条静默降级掩盖的。
    status.value = msg
    if (msg.startsWith('❌')) window.alert(msg)
  }, (e: unknown) => {
    status.value = `❌ 写回异常：${String((e as Error)?.message || e)}`
  })
}

function loadDemoData() {
  kb.loadDemo()
  pickChapter()
  status.value = '已载入合成示例数据（app/src/demo/ 占位题，非真题）。'
}

function addChapter() {
  const raw = window.prompt('新章 sheet 名（如 chap10）')
  if (!raw) return
  // D247：与 addChapter 内部同一套净化（此前 select 绑定的是未净化名 → 含非法字符时选不中）
  const name = raw.replace(/[[\]:*?/\\]/g, '_').slice(0, 31)
  if (!name) return
  kb.addChapter(activeKind.value, name)
  activeChap.value = name
  kb.persist()   // D247：新增章此前只改内存，刷新即丢
}
</script>

<template>
  <section>
    <div class="card">
      <h2>题库编辑器 <small style="font-weight:400;color:var(--c-muted)">xlsx = source of truth（docs/05-D3）：浏览器内直接读写，kind 多 sheet=章</small></h2>
      <p class="hint">
        列结构与 engine <code>assist kb</code> 兼容：id / content / img_path / page / related / type / solution / note。
        教师既有 xlsx 可直接读入编辑；写回优先由引擎 <code>POST /kb/write</code> 做样式保留写回（openpyxl 只改 cell.value + 自动快照），引擎离线时回退 File System Access API 原地保存或导出文件替换。
        连接目录时可选择 <b>workspace 根</b> 或 <b>kb 目录本身</b>（自动识别，不会写进 kb/kb）；两种回退路径都会在覆盖前把旧文件备份到 <code>.history/&lt;时间戳&gt;/</code>。
      </p>
      <p>
        <label class="btn as-label btn-file" for="kb-file">载入教师 xlsx…</label>
        <input type="file" accept=".xlsx" hidden id="kb-file" @change="selectXlsx" />
        <button class="btn" style="margin-left:8px" :disabled="reloadBusy"
                @click="reloadFromEngine"
                title="从引擎重读**当前题库**的 xlsx（AI 标注知识点后，用它把 related 拉回来）">
          {{ reloadBusy ? '重载中…' : '🔄 从引擎重载题库' }}
        </button>
        <button class="btn" style="margin-left:8px" @click="loadDemoData">载入示例数据</button>
        <button class="btn" style="margin-left:8px" @click="kb.downloadExample(activeKind)">⬇ 下载示例 xlsx（{{ activeKind }}-example.xlsx）</button>
        <button class="btn" style="margin-left:8px" :disabled="!caps.directoryPicker" @click="connectWorkspace"
          :title="caps.insecure ? writeHint : '可连接 workspace 根目录（其下有 kb/）或直接连接 kb 目录；引擎会按目录内容自动识别，不会写进 kb/kb'">
          {{ getKbDirHandle() ? `工作目录：${kb.fsDirName}` : '连接 workspace/kb 目录（自动识别，Chrome/Edge）…' }}
        </button>
      </p>
      <div class="notice" v-if="caps.insecure" style="margin-top:6px">
        当前为局域网预览（http://IP，非安全上下文）：载入/编辑/导出 xlsx 均可用（文件选择方式）；
        "连接本地题库目录 / 原地写回"不可用——请用「导出」下载文件，教师手动放回 workspace 的 kb/。{{ writeHint }}
      </div>
      <div class="notice" v-else-if="!caps.full">{{ caps.browserHint }}</div>
      <p class="hint" v-if="status">{{ status }}</p>
    </div>

    <div class="card">
      <h2>浏览与编辑</h2>
      <p>
        <label class="field">kind：
          <select v-model="activeKind" @change="switchKind">
            <option v-for="k in KB_KINDS" :key="k" :value="k">{{ KB_KIND_LABELS[k] }}</option>
          </select>
        </label>
        <label class="field">章（sheet）：
          <select v-model="activeChap">
            <option v-for="c in kb.book(activeKind).chapters" :key="c.name" :value="c.name">{{ c.name }}（{{ c.rows.length }} 题）</option>
          </select>
        </label>
        <button class="btn small" @click="addChapter">＋新增章</button>
        <button
          class="btn small"
          style="margin-left:6px"
          :disabled="activeChap === ''"
          @click="kb.removeChapter(activeKind, activeChap); pickChapter(); kb.persist()"
        >删除本章</button>
        <label class="field" style="margin-left:14px">筛选关键字：<input type="text" v-model="filter" placeholder="id / 题干关键词" /></label>
      </p>

      <!-- D247：浏览器没记住题库/题图时必须显性告警（过去是静默吞掉 → 刷新后新题/题图"消失"）。
           注意：必须放在 v-if/v-else 链**之前**，否则会打断下方 table 的 v-else 配对。 -->
      <div v-if="kb.persistError" class="notice" style="border-color:#c0392b;color:#c0392b">
        ⚠ {{ kb.persistError }}
      </div>
      <div v-if="settings.figPersistError" class="notice" style="border-color:#c0392b;color:#c0392b">
        ⚠ {{ settings.figPersistError }}
      </div>

      <div v-if="!kb.hasData" class="notice">题库为空：请「载入教师 xlsx」或点「载入示例数据」先把数据读进内存（数据只在本机浏览器/本地目录，不上传）。</div>
      <table v-else class="grid">
        <thead>
          <tr>
            <th style="width:110px">id</th>
            <th>content</th>
            <th style="width:150px">img_path</th>
            <th style="width:50px">page</th>
            <th style="width:90px">related</th>
            <th style="width:70px">type</th>
            <th>solution</th>
            <th style="width:110px">note</th>
            <th style="width:40px"></th>
          </tr>
        </thead>
        <tbody>
          <!-- D220：行 key 必须与可编辑字段（尤其 id）无关。
               旧写法把 id 拼进 key，会在输入 id 时每敲一个字就换 key →
               Vue 销毁并重建整行 → 输入框失焦，只能“一次输入一个字再点回来”。 -->
          <tr v-for="(r, idx) in visibleRows" :key="rowKey(r, idx)">
            <td v-for="col in (['id','content','img_path','page','related','type','solution','note'] as const)" :key="col"
                :class="col === 'content' ? 'cell-content' : ''">
              <template v-if="col === 'img_path'">
                <div style="display:flex; align-items:center; gap:4px">
                  <input v-model="r.img_path" @change="kb.touch(); kb.persistDebounced()" placeholder="fig/xxx.png" style="min-width:70px" />
                  <img v-if="figThumb(r.img_path)" :key="`${r.img_path}#${figRev}`"
                    :src="figThumb(r.img_path)" alt="题图缩略"
                    style="height:26px; max-width:60px; object-fit:contain; border:1px solid var(--c-border); border-radius:4px"
                    title="本浏览器素材库命中（B3/D46-5）：预览/打印显示此真图" />
                  <button class="btn small" title="B3/D46-5：上传题图→本浏览器素材库即时预览；已连 kb 目录时写回 fig/（引擎通道 base64 内嵌）。再次点击=更换图片"
                    @click="uploadFig(r)">📷</button>
                  <button v-if="r.img_path" class="btn small" title="清除该行题图（只改 img_path，不删素材文件）"
                    @click="clearFig(r)">✕</button>
                </div>
              </template>
              <template v-else-if="col === 'related'">
                <div style="display:flex; align-items:center; gap:4px">
                  <input v-model="r.related" @change="kb.touch(); kb.persistDebounced()"
                         style="min-width:60px" />
                  <button class="btn small" title="查看知识点版本 / 词表命中，并可编辑写回（D166）"
                          @click="openRelated(r)">🔍</button>
                </div>
              </template>
              <template v-else-if="col === 'solution'">
                <div style="display:flex; align-items:center; gap:4px">
                  <span class="hint" style="margin:0; max-width:180px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap"
                        :title="solCell(r).full">{{ solCell(r).text }}</span>
                  <span v-if="solCell(r).badge" class="hint" style="margin:0; font-size:11px; white-space:nowrap">{{ solCell(r).badge }}</span>
                  <button class="btn small" :title="solCell(r).hasVersions ? '预览题目与答案（多版本勾选/置顶，D89）' : '预览题目与答案（暂无版本库记录）'"
                          @click="openSolution(r)">{{ solCell(r).hasVersions ? '🔍 预览' : '🔍' }}</button>
                </div>
              </template>
              <input v-else
                v-model="r[col]"
                @change="kb.touch(); kb.persistDebounced()"
              />
            </td>
            <td>
              <button class="btn small" title="删除此题" @click="kb.removeRow(activeKind, activeChap, kb.book(activeKind).chapters.find((c) => c.name === activeChap)!.rows.indexOf(r)); kb.persist()">✕</button>
            </td>
          </tr>
        </tbody>
      </table>
      <p style="margin-top:10px" v-if="activeChap">
        <button class="btn" @click="kb.addRow(activeKind, activeChap); kb.persist()">＋新增一行（题）</button>
        <button class="btn primary" style="margin-left:10px" @click="saveOrExport(activeKind)"
          :title="getKbDirHandle() ? `写回 ${kb.fsDirName}/…/${activeKind}.xlsx（自动识别 workspace 根或 kb 目录；覆盖前自动备份到 .history/<时间戳>/）` : (caps.insecure ? 'LAN 预览下下载文件，教师手动放回 workspace 的 kb/；原地写回需本机 localhost/https 打开' : '导出 xlsx 文件（可用其替换本地文件）')">
          {{ getKbDirHandle() ? `写回 ${activeKind}.xlsx` : (caps.insecure ? `下载 ${activeKind}.xlsx（手动放回 workspace）` : `导出 ${activeKind}.xlsx`) }}
        </button>
        <button class="btn" style="margin-left:8px" @click="kb.downloadKind(activeKind, '.copy')">导出副本（另存）</button>
      </p>
      <p class="hint" v-if="caps.insecure">LAN 预览（非安全上下文）提示：写回按钮已改为"下载文件（教师手动放回 workspace）"；原地写回需本机用 localhost / https 打开。</p>
      <p class="hint">说明：纯浏览不需要引擎；以上操作都在浏览器内完成。</p>
    </div>
  </section>

    <!-- D166：知识点预览/编辑弹窗（与参考答案预览同构） -->
    <div v-if="relOpen" class="backdrop" @click.self="closeRelated">
      <div class="modal" style="max-width:620px; width:92vw; max-height:84vh; overflow:auto">
        <h3 style="margin-top:0">知识点 · <code>{{ relQid }}</code></h3>
        <p class="hint" style="margin:0 0 6px">题目内容：</p>
        <div class="sol-math"
             style="border:1px solid var(--c-border); border-radius:6px; padding:8px; margin-bottom:10px">
          <div v-if="relContent" v-html="renderRich(relContent)"></div>
          <span v-else class="hint">（无题干）</span>
        </div>

        <p v-if="relBusy" class="hint">读取中…</p>
        <template v-else-if="relDoc">
          <p class="hint" style="margin:0 0 4px">
            当前生效知识点（{{ (relDoc.terms || []).length }} 个）：
            <span v-if="relDoc.fromKbFallback" class="hint">（来自题库 related 旧列，尚未建立版本库）</span>
            <span v-if="relDoc.pinned_by" class="hint">· 由 {{ relDoc.pinned_by === 'human' ? '教师' : 'AI' }} 锁定</span>
          </p>
          <div class="terms" style="margin-bottom:8px">
            <span v-for="t in (relDoc.terms || [])" :key="t" class="term">{{ t }}</span>
            <span v-if="!(relDoc.terms || []).length" class="hint">（空）</span>
          </div>

          <p class="hint" style="margin:0 0 2px">受控词表核对：</p>
          <p class="hint" style="margin:0 0 8px">
            <span v-if="(relDoc.vocabHits || []).length">
              ✅ 命中 {{ relDoc.vocabHits!.length }} 个：{{ relDoc.vocabHits!.join('、') }}
            </span>
            <span v-if="(relDoc.vocabMisses || []).length" style="color:#b45309; display:block">
              ⚠ 词表外 {{ relDoc.vocabMisses!.length }} 个：{{ relDoc.vocabMisses!.join('、') }}
              （建议归一为词表术语）
            </span>
            <span v-if="!(relDoc.vocabHits || []).length && !(relDoc.vocabMisses || []).length"
                  class="hint">（无）</span>
          </p>

          <p class="hint" style="margin:0 0 4px">
            历史版本（{{ (relDoc.versions || []).length }} 版，追加不可覆盖）：
          </p>
          <ul style="list-style:none; padding:0; margin:0 0 8px">
            <li v-for="v in (relDoc.versions || [])" :key="v.id"
                style="display:flex; align-items:flex-start; gap:8px; padding:4px 0;
                       border-bottom:1px dashed var(--c-border); font-size:13px">
              <b style="min-width:34px">{{ v.id }}</b>
              <span style="flex:1">
                {{ (v.terms || []).join('、') || '（空）' }}
                <span class="hint">{{ v.source === 'ai' ? 'AI' : '人工' }}<template v-if="v.model"> · {{ v.model }}</template><template v-if="v.at"> · {{ v.at }}</template><template v-if="v.note"> · {{ v.note }}</template></span>
              </span>
              <span v-if="relDoc.pinnedVersion === v.id" title="当前生效">★</span>
            </li>
            <li v-if="!(relDoc.versions || []).length" class="hint">（暂无版本记录）</li>
          </ul>

          <template v-if="!relEditing">
            <button class="btn small primary" :disabled="relBusy" @click="relEditing = true">
              ✏️ 编辑知识点
            </button>
          </template>
          <template v-else>
            <label class="hint" style="display:block; margin:0 0 2px">
              用逗号/顿号分隔；保存会**追加新版本**（不覆盖历史，自动快照）
            </label>
            <textarea v-model="relDraft" rows="3"
              style="width:100%; font-family:inherit; font-size:13px; padding:6px 8px;
                     border:1px solid var(--c-border); border-radius:6px"></textarea>
            <p style="margin:6px 0 0; display:flex; gap:8px">
              <button class="btn small primary" :disabled="relBusy" @click="saveRelated">
                保存为新版本
              </button>
              <button class="btn small" :disabled="relBusy" @click="relEditing = false">取消</button>
            </p>
          </template>
        </template>
        <p v-if="relMsg" class="hint" style="margin:6px 0 0">{{ relMsg }}</p>
        <div style="display:flex; justify-content:flex-end; margin-top:8px">
          <button class="btn" @click="closeRelated">关闭</button>
        </div>
      </div>
    </div>

    <!-- D89-N4：solution 多版本预览/管理弹窗 -->
    <div v-if="solOpen" class="backdrop" @click.self="closeSolution">
      <div class="modal" style="max-width:640px; width:92vw; max-height:84vh; overflow:auto">
        <h3 style="margin-top:0">题目与答案 · <code>{{ solQid }}</code></h3>
        <p class="hint" style="margin:0 0 6px">题目内容：</p>
        <!-- D112：题干可能含公式/图片，按 md+html 渲染（此前纯文本插值 → 公式显示源码） -->
        <div ref="solContentEl" class="sol-math"
             style="border:1px solid var(--c-border); border-radius:6px; padding:8px; margin-bottom:10px">
          <div v-if="solContent" v-html="renderRich(solContent)"></div>
          <span v-else class="hint">（无题干）</span>
        </div>

        <p class="hint" style="margin:0 0 4px">
          答案版本（勾选查看；★=生效/置顶）；
          <span v-if="solVersions.length">{{ solVersions.length }} 版</span>
          <span v-else-if="!solBusy">（引擎离线或暂无版本：下方为题库 solution 旧列）</span>
        </p>
        <ul style="list-style:none; padding:0; margin:0 0 8px">
          <li v-for="v in solVersions" :key="v.id"
              style="display:flex; align-items:center; gap:8px; padding:4px 0; border-bottom:1px dashed var(--c-border)">
            <input type="radio" :value="v.id" v-model="solPick" />
            <span style="min-width:42px"><b>{{ v.id }}</b></span>
            <span class="hint" style="margin:0">{{ v.source === 'ai' ? 'AI' : '人工' }}<template v-if="v.model"> · {{ v.model }}</template><template v-if="v.at"> · {{ v.at }}</template></span>
            <span style="flex:1"></span>
            <span v-if="v.pinned" title="生效答案">★</span>
            <button class="btn small" :disabled="v.pinned || solBusy" @click="solPin(v)">置顶</button>
            <button class="btn small" :disabled="solBusy" @click="solRm(v)">删除</button>
          </li>
        </ul>
        <!-- D105：预览态（渲染 md+html：SVG/表格/公式） -->
        <div v-if="!solEditing" ref="solTextEl" class="sol-math"
             style="border:1px solid var(--c-border); border-radius:6px; padding:8px; min-height:48px; white-space:normal">
          <template v-if="solShown">
            <div v-html="renderRich(solShown.text) || '<span class=&quot;hint&quot;>（空）</span>'"></div>
          </template>
          <template v-else-if="solFallback">
            <!-- D112：旧列同样是 md+html（含 $..$ / 内联 <svg>），必须渲染而不是原样输出源码。
                 此前用 {{ solFallback }} 纯文本插值 → 图不显示、公式显示成 \(x\)。 -->
            <div v-html="renderRich(solFallback)"></div>
            <span class="hint">（题库 solution 旧列；可「收编为 v1」纳入版本库）</span>
          </template>
          <span v-else class="hint">（暂无答案）</span>
        </div>
        <!-- D105：编辑态（源码 + 实时预览） -->
        <div v-else style="display:flex; gap:8px; align-items:stretch; flex-wrap:wrap">
          <textarea v-model="solDraft" @input="renderDraft" rows="12"
            placeholder="支持 Markdown + HTML 白名单：表格、**加粗**、$公式$、内联 <svg> 示意图、data:image 图片"
            style="flex:1 1 300px; min-width:260px; font-family:ui-monospace,Menlo,Consolas,monospace; font-size:12px;
                   padding:6px 8px; border:1px solid var(--c-border); border-radius:6px; resize:vertical"></textarea>
          <div ref="solPreviewEl" class="sol-math"
               style="flex:1 1 300px; min-width:260px; border:1px solid var(--c-border); border-radius:6px; padding:8px;
                      min-height:120px; overflow:auto; background:#fcfcfd"></div>
        </div>
        <p style="margin:8px 0 0; display:flex; gap:8px; flex-wrap:wrap">
          <template v-if="!solEditing">
            <button class="btn small primary" :disabled="solBusy || !solShown" @click="beginEdit">✏️ 编辑源码</button>
            <button class="btn small" :disabled="solBusy || !solFallback.trim()" @click="solAdd(true)">＋ 把旧列收编为首版</button>
            <button class="btn small" :disabled="solBusy || !solShown" @click="solAdd(false)">＋ 复制当前版为人工新版本</button>
          </template>
          <template v-else>
            <button class="btn small primary" :disabled="solBusy" @click="saveDraft(true)">保存为新版本并置顶</button>
            <button class="btn small" :disabled="solBusy" @click="saveDraft(false)">仅保存为新版本</button>
            <button class="btn small" :disabled="solBusy" @click="cancelEdit">取消</button>
          </template>
          <span style="flex:1"></span>
          <button class="btn small" @click="closeSolution">关闭</button>
        </p>
        <p class="hint" v-if="solMsg">{{ solMsg }}</p>
      </div>
    </div>

</template>
