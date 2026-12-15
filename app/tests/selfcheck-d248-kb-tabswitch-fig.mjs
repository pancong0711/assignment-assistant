/** D248：切页丢题 + 作业纸题图不显示（D247 后的现场回归）。
 *
 * 现场：载入引擎题库 → 点作业纸设计 → 点回题库编辑器，刚载入的题目消失；
 * 作业纸设计里原来有图有题的题目，载入引擎题库后题图不显示。
 *
 * 根因（代码审计，见 docs/185-D248）：
 *  1) KbEditorView 每次挂载都调 kb.restorePersisted()，它无条件用 localStorage
 *     旧快照覆盖内存 → 引擎重载（只做 persistDebounced 400ms）在切页时被冲掉；
 *     persist 配额失败时必现。且无 localStorage 时 restore 返回 false →
 *     pickChapter 不执行 → activeChap='' → 表格一行都不显示。
 *  2) 引擎 read_xlsx 返回绝对 img_path（Windows 反斜杠）；PWA 渲染按 basename
 *     查 figAssets（曾经 split('/') 取不到）。D247 已修，此处守卫不能回退。
 *  3) SheetPreviewSection 的 liveKey 未含 settings.figAssets → 题图素材异步
 *     入库（连接目录扫描 kb/fig）后实时预览不重建，一直停在占位框。
 *  4) 启动时 restoreWorkspace() 异步读盘可直接覆盖用户刚载入的引擎题库。
 *  5) loadWorkspaceKbFiles 每读一张图就整包写一次 localStorage（O(n²)）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createPinia, setActivePinia } from 'pinia'
import * as XLSX from 'xlsx'
import {
  emptyTaskpad, expandPadItems, imgBasename, kbRelativeImgPath,
  readKbXlsx, stringifySheetHtml, useKbStore,
} from './d248-kb-tabswitch.bundle.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const appRoot = join(__dirname, '..')
const pkg = JSON.parse(fs.readFileSync(join(appRoot, 'package.json'), 'utf8'))
const errors = []
const must = (c, m) => { if (!c) errors.push(m) }

// ---- 最小浏览器环境 shim ----
const ls = new Map()
globalThis.localStorage = {
  getItem: (k) => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => ls.set(k, String(v)),
  removeItem: (k) => ls.delete(k),
  clear: () => ls.clear(),
}
globalThis.window = globalThis
globalThis.document = { createElement: () => ({ click() {}, remove() {}, style: {} }),
                       body: { appendChild() {}, removeChild() {} } }
globalThis.URL.createObjectURL = () => 'blob:x'
globalThis.URL.revokeObjectURL = () => {}

setActivePinia(createPinia())
const kb = useKbStore()

const row = (id, content, img = '') => ({ id, content, img_path: img, page: '', related: '',
                                         type: '', solution: '', note: '' })

/* ---------- 1) 切回题库编辑器不得用旧快照覆盖内存 ---------- */
kb.books.problems.chapters = [{ name: 'chap01', rows: [row('chap01-old', '旧题')] }]
kb.persist()                                   // localStorage = 旧快照（1 题）
const engineKb = { problems: { chap01: [
  row('chap01-01', '新题1', '/home/t/ws/kb/fig/a.png'),
  row('chap01-02', '新题2', 'C:\\Users\\t\\ws\\kb\\fig\\b.png'),
] } }
kb.adoptEngineKb(engineKb)
kb.persistDebounced()                          // 模拟 reloadFromEngine 的 400ms 防抖
must(kb.books.problems.chapters[0].rows.length === 2, 'adoptEngineKb 后内存应有 2 题')

// 模拟「点作业纸设计 → 点回题库编辑器」（组件重挂载 → 旧代码在这里 restorePersisted）
const restored = kb.restorePersisted()
must(restored === false, 'restorePersisted() 在内存已有数据时不应覆盖并返回 true')
must(kb.books.problems.chapters[0].rows.length === 2,
  `切回后题目被旧快照覆盖：${kb.books.problems.chapters[0].rows.length}`)

// 只有显式 force 才允许恢复
must(kb.restorePersisted(true) === true, 'force=true 时应允许显式恢复')
must(kb.books.problems.chapters[0].rows.length === 1, 'force 恢复应读到旧快照')
kb.adoptEngineKb(engineKb)                     // 再载入一次，继续后续检查

/* ---------- 2) flushPersist 立刻落盘（切页/离开时调用） ---------- */
kb.persistDebounced(60_000)                    // 故意留一个长防抖
kb.flushPersist()
const dump = JSON.parse(ls.get('assignment-assistant.kb.v1'))
must(dump.books.find((b) => b.kind === 'problems').chapters[0].rows.length === 2,
  'flushPersist 未把当前内存写入 localStorage')

/* ---------- 3) 题图路径归一 + figAssets 命中渲染 ---------- */
const rows = kb.books.problems.chapters[0].rows
must(rows[0].img_path === 'fig/a.png', `POSIX 绝对路径未折回：${rows[0].img_path}`)
must(rows[1].img_path === 'fig/b.png', `Windows 绝对路径未折回：${rows[1].img_path}`)
must(imgBasename(rows[1].img_path) === 'b.png', 'imgBasename 未兼容反斜杠')
must(kbRelativeImgPath('fig/a.png') === 'fig/a.png', '相对路径应原样保留')

// 3b) xlsx 读入同样归一（旧版写回的机器绝对路径不会带进内存）
const aoa = [
  ['id', 'content', 'img_path', 'page', 'related', 'type', 'solution', 'note'],
  ['01', '带图题', 'C:\\Users\\t\\ws\\kb\\fig\\c.png', '', '', '', '', ''],
]
const wb = XLSX.utils.book_new()
XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'chap04')
const buf = XLSX.write(wb, { bookType: 'xlsx', type: 'array' })
const book = await readKbXlsx(buf, 'problems')
must(book.chapters[0].rows[0].img_path === 'fig/c.png',
  `readKbXlsx 未归一 img_path：${book.chapters[0].rows[0].img_path}`)

// 3c) 作业纸模板：figAssets 命中 → 真图；未命中 → 占位框（不是空白）
const pad = emptyTaskpad()
pad.items = [{ kb: 'problems', chap: 'chap01', ids: ['01'], tag: 't' }]
const items = expandPadItems(pad, (k) => kb.book(k), kb.effectiveSolution)
must(items.length === 1 && items[0].imgPath === 'fig/a.png',
  `expandPadItems 未取到题图路径：${JSON.stringify(items.map((i) => i.imgPath))}`)
const render = (figAssets) => stringifySheetHtml([{ pad, items }], {
  students: [{ name: '', number: '', class: '', tag: '' }],
  includeSolution: false, includeWatermark: false, includePageText: false,
  figAssets, katex: 'cdn',
})
must(/<img class="q-img"/.test(render({ 'a.png': 'data:image/png;base64,AAA' })),
  'figAssets 命中 basename 时未渲染真图')
must(/class="q-img-ph"/.test(render({})), 'figAssets 未命中时应渲染占位框')

/* ---------- 3d) ingestFigAssets：批量入库、幂等、版本号 ---------- */
const { useSettingsStore } = await import('./d248-kb-tabswitch.bundle.mjs')
const settings = useSettingsStore()
const rev0 = settings.figAssetsRev
const n1 = settings.ingestFigAssets({ 'x.png': 'data:image/png;base64,XX', 'y.png': 'data:image/png;base64,YY' })
must(n1 === 2, `ingestFigAssets 新增数应为 2，实际 ${n1}`)
must(settings.figAssetsRev === rev0 + 1, 'ingestFigAssets 应只递增一次版本号')
const n2 = settings.ingestFigAssets({ 'x.png': 'data:image/png;base64,XX' })
must(n2 === 0 && settings.figAssetsRev === rev0 + 1, '内容一致时应幂等跳过且不递增版本号')

/* ---------- 4) 源码契约（防回归） ---------- */
const view = fs.readFileSync(join(appRoot, 'src/views/KbEditorView.vue'), 'utf8')
const store = fs.readFileSync(join(appRoot, 'src/stores/kb.ts'), 'utf8')
const preview = fs.readFileSync(join(appRoot, 'src/components/SheetPreviewSection.vue'), 'utf8')
const xlsxSrc = fs.readFileSync(join(appRoot, 'src/lib/kbXlsx.ts'), 'utf8')

must(!/onMounted\([\s\S]{0,600}kb\.restorePersisted\(\)/.test(view),
  'KbEditorView 挂载时仍调用 restorePersisted()（会覆盖内存中的新题）')
must(/if \(kb\.hasData\) pickChapter\(/.test(view),
  '挂载时未在 hasData 时选中章节（无 localStorage 时表格会空白）')
must(/onUnmounted\([\s\S]{0,120}flushPersist\(\)/.test(view),
  '离开题库编辑器时未 flushPersist()')
must(/restorePersisted\(force = false\)/.test(store) && /if \(!force && this\.hasData\) return false/.test(store),
  'restorePersisted 未加非破坏性保护')
must(/flushPersist\(\)/.test(store), 'store 缺少 flushPersist()')
must(/dataRev/.test(store) && /guard: true/.test(store),
  'restoreWorkspace 的异步扫描未加 dataRev 守卫')
must(/cancelled = Boolean\(opts\.guard && this\.dataRev !== rev0\)/.test(store),
  'loadWorkspaceKbFiles 未实现守卫取消')
const liveKeySrc = preview.split('liveKey')[1]?.split('\n').slice(0, 8).join('\n') || ''
must(/settings\.figAssetsRev/.test(liveKeySrc),
  'SheetPreviewSection.liveKey 未包含题图素材版本号（题图异步到位后预览不刷新）')
must(/kbRelativeImgPath/.test(xlsxSrc), 'readKbXlsx 未归一 img_path')
const settingsSrc = fs.readFileSync(join(appRoot, 'src/stores/settings.ts'), 'utf8')
must(/ingestFigAssets/.test(store) && /ingestFigAssets/.test(settingsSrc),
  'loadWorkspaceKbFiles 未批量入库题图（ingestFigAssets）')
must(/figAssetsRev \+= 1/.test(settingsSrc), '题图入库未递增 figAssetsRev')

must(/selfcheck:d248/.test(String(pkg.scripts?.['selfcheck'] || '')), 'selfcheck 链未接入 d248')
must(!!pkg.scripts?.['selfcheck:d248'], 'package.json 缺少 selfcheck:d248')

if (errors.length) {
  for (const e of errors) console.error(`✗ ${e}`)
  process.exit(1)
}
console.log('OK d248-kb-tabswitch-fig：切页不覆盖内存 · flush 落盘 · img_path 归一 · figAssets 渲染 · 启动扫描守卫')
