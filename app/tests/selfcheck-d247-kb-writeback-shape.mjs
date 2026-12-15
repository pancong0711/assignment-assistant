/** D247：题库「样式保留写回」的形状契约 + 失败不再静默降级。
 *
 * 教师现场：`已写回 kb/problems.xlsx（旧文件已备份到 .history/…）；引擎样式写回失败：
 * kind/chapters required` —— PWA 传 `[{name, rows}]`，serve 只认 `{sheet:[条目]}`，
 * 于是每次都被拒，然后**用 SheetJS 纯数据覆盖 xlsx**（丢字体/边框/列宽/批注），
 * 却把失败塞进成功文案的尾巴里。
 * 本自检锁三件事：
 *   A) writeKbViaEngine 区分「引擎无响应」与「引擎明确拒绝」（network 标记）；
 *   B) 引擎明确拒绝时 saveKind **不写盘**并返回 ❌（不再静默覆盖教师文件）；
 *   C) 成功路径回报章数/题数，且发送的是 PWA 的数组形状（引擎侧已兼容）。 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createPinia, setActivePinia } from 'pinia'
import { imgBasename, isEngineNetworkError, kbRelativeImgPath, setKbDirHandle,
  useKbStore, useSettingsStore, writeKbViaEngine } from './d247-kb-write.bundle.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const appRoot = join(__dirname, '..')
const pkg = JSON.parse(fs.readFileSync(join(appRoot, 'package.json'), 'utf8'))
const errors = []
const must = (c, m) => { if (!c) errors.push(m) }

// localStorage / window shim（node 环境）
const ls = new Map()
globalThis.localStorage = {
  getItem: (k) => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => ls.set(k, String(v)),
  removeItem: (k) => ls.delete(k),
  clear: () => ls.clear(),
}
globalThis.window = globalThis

setActivePinia(createPinia())
const kb = useKbStore()
const settings = useSettingsStore()

/* ---------- A) writeKbViaEngine 的错误分类 ---------- */
const sentBodies = []
function mockFetch(handler) {
  globalThis.fetch = async (url, init) => {
    if (init?.body) sentBodies.push(JSON.parse(init.body))
    return handler(url, init)
  }
}
const res = (status, obj) => ({
  ok: status >= 200 && status < 300, status,
  json: async () => obj,
})

// A1: 网络层失败 → network=true（可降级）
mockFetch(async () => { throw new TypeError('Failed to fetch') })
let err = null
await writeKbViaEngine('http://127.0.0.1:8601', '', 'problems', []).catch((e) => { err = e })
assert.ok(err, '网络失败必须抛错')
must(isEngineNetworkError(err), 'fetch reject 应判定为引擎无响应（允许降级）')

// A2: 引擎 400 + error → network=false（不得降级）
mockFetch(async () => res(400, { ok: false, error: 'problems：第 1 个章节缺少 name' }))
err = null
await writeKbViaEngine('http://127.0.0.1:8601', '', 'problems', [{ name: 'chap01', rows: [] }])
  .catch((e) => { err = e })
assert.ok(err, '4xx 必须抛错')
must(!isEngineNetworkError(err), '引擎明确拒绝不得视为无响应')
must(/缺少 name/.test(err.message), `应把引擎原因原样带出：${err.message}`)

// A3: 200 ok → 返回统计，且 body 是 PWA 数组形状
sentBodies.length = 0
mockFetch(async () => res(200, { ok: true, path: '/ws/kb/problems.xlsx', chapters: 2, rows: 5 }))
kb.books.problems.chapters = [
  { name: 'chap01', rows: [{ id: 'a', content: '', img_path: '', page: '', related: '',
                             type: '', solution: '', note: '' }] },
  { name: 'chap04', rows: [] },
]
settings.engineOnline = true
settings.engineUrl = 'http://127.0.0.1:8601'
settings.engineToken = ''
const r = await writeKbViaEngine(settings.engineUrl, settings.engineToken, 'problems',
                                 kb.books.problems.chapters)
must(r.path === '/ws/kb/problems.xlsx' && r.chapters === 2 && r.rows === 5,
  `成功应回报写入统计：${JSON.stringify(r)}`)
// 发送前必须规范成 dict（兼容现场未更新的旧引擎；新引擎 normalize_chapters 再兜一层）
const sentCh = sentBodies.at(-1)?.chapters
must(sentCh && !Array.isArray(sentCh) && typeof sentCh === 'object',
  `发送的 chapters 应为 {sheet:[条目]} 形状：${JSON.stringify(sentCh)}`)
must(Array.isArray(sentCh.chap01) && sentCh.chap01.length === 1 && sentCh.chap01[0].id === 'a',
  `章节条目丢失：${JSON.stringify(sentCh)}`)

/* ---------- B) 引擎拒绝 → 不落盘、返回 ❌ ---------- */
// 没有 FSA 句柄的情况下，旧实现会走 downloadKind（浏览器下载）——同样不该发生。
let downloaded = 0
globalThis.URL.createObjectURL = () => { downloaded += 1; return 'blob:x' }
mockFetch(async () => res(400, { ok: false, error: 'kind/chapters required' }))
const msg = await kb.saveKind('problems')
must(msg.startsWith('❌'), `引擎拒绝时应返回失败文案，实际：${msg}`)
must(/kind\/chapters required|缺少|章节/.test(msg), `应包含引擎给出的原因：${msg}`)
must(downloaded === 0, `引擎拒绝时不得再导出/覆盖文件（download×${downloaded}）`)

/** 造一个最小 File System Access 目录句柄（node 环境无 FSA）：
 *  listDirEntryNames → values()；readFileInDir/writeFileInDir → getFileHandle。 */
function fakeKbDir(written) {
  const mkDir = (name, kids) => {
    const d = {
      name, kind: 'directory', kids,
      async getDirectoryHandle(n, o) {
        if (d.kids[n]) return d.kids[n]
        if (o?.create) { d.kids[n] = mkDir(n, {}); return d.kids[n] }
        throw new Error('no such dir')
      },
      async getFileHandle(n, o) {
        const key = `f:${n}`
        if (!d.kids[key] && !o?.create) throw new Error('no such file')
        if (!d.kids[key]) {
          const fh = {
            kind: 'file', name: n, _blob: null,
            async createWritable() {
              return { async write(b) { fh._blob = b }, async close() { written[n] = fh._blob } }
            },
            async getFile() { return { arrayBuffer: async () => new ArrayBuffer(0) } },
          }
          d.kids[key] = fh
        }
        return d.kids[key]
      },
      values() {
        return (function * () {
          for (const [k, v] of Object.entries(d.kids)) {
            if (k.startsWith('f:')) continue
            yield v ?? { kind: 'file', name: k }
          }
        })()
      },
    }
    return d
  }
  // 连的是 workspace 根（含 kb/）——store 需据此判定写 kb/problems.xlsx
  return mkDir('ws', { kb: mkDir('kb', { 'problems.xlsx': null }) })
}

/* ---------- C) 引擎无响应 → 仍允许降级（D11），但文案必须写明丢了样式 ---------- */
// 这一档刻意保留 File System Access / 下载兜底：LAN 预览与「先编辑、后起引擎」是常态，
// 教师明确要求不能因为引擎没起来就完全无法保存。区别在于**不再谎报成功**。
mockFetch(async (u) => {
  if (String(u).includes('/status')) return res(200, { name: 'assist-engine', version: '0.0' })
  throw new TypeError('Failed to fetch')
})
const fakeEl = () => ({ click() {}, remove() {}, style: {}, set href(_v) {}, textContent: '' })
globalThis.document = { createElement: fakeEl, body: { appendChild() {}, removeChild() {} } }
let dlCount = 0
globalThis.URL.createObjectURL = () => { dlCount += 1; return 'blob:x' }
globalThis.URL.revokeObjectURL = () => {}
settings.engineOnline = true
// 已连接目录句柄 → 降级应走「原地纯数据写回」，并且文案必须写明会丢样式
const written = {}
setKbDirHandle(fakeKbDir(written))
kb.fsDirName = 'ws'
const msg2 = await kb.saveKind('problems')
must(/无响应|丢失 xlsx 样式/.test(msg2), `无响应时应说明降级丢样式：${msg2}`)
must(dlCount === 0 && Object.keys(written).includes('problems.xlsx'),
  `有目录句柄时应原地写而非下载（download×${dlCount}, written=${JSON.stringify(Object.keys(written))}）`)
setKbDirHandle(undefined)
kb.fsDirName = ''

/* ---------- D) persist 失败必须可见（"刷新后新题消失"的根因） ---------- */
const big = 'x'.repeat(5 * 1024 * 1024)
const realSet = globalThis.localStorage.setItem.bind(globalThis.localStorage)
globalThis.localStorage.setItem = (k, v) => {
  if (String(k).endsWith('kb.v1') && String(v).length > 1024) {
    const e = new Error('exceeded the quota')
    e.name = 'QuotaExceededError'
    throw e
  }
  realSet(k, v)
}
kb.addRow('problems', 'chap01')
kb.persist()
must(/配额|已满/.test(kb.persistError), `持久化失败应留下可见原因，实际：「${kb.persistError}」`)
globalThis.localStorage.setItem = realSet
kb.persistError = ''
kb.persist()
must(kb.persistError === '', '恢复正常后 persistError 应清空')

/* ---------- E) img_path 往返归一（"写回后题图不显示"） ---------- */
// 引擎 read_xlsx 会把题图解析成绝对路径；PWA 若原样展示/回写：
//  - 换机器/导出 zip 后图全失效；
//  - Windows 反斜杠路径下 split('/') 取不到 basename → 本地题图库命中失败 → 只剩占位框。
must(kbRelativeImgPath('fig/a.png') === 'fig/a.png', '相对路径应原样保留')
must(kbRelativeImgPath('/ws/kb/fig/a.png') === 'fig/a.png', 'POSIX 绝对路径应折回 fig/a.png')
must(kbRelativeImgPath('C:\\ws\\kb\\fig\\a.png') === 'fig/a.png', 'Windows 绝对路径应折回 fig/a.png')
must(kbRelativeImgPath('/other/machine/x.png') === 'fig/x.png', 'kb 外绝对路径应折到 fig/<basename>')
must(kbRelativeImgPath('') === '', '空串应保持空串')
must(imgBasename('C:\\ws\\fig\\a.png') === 'a.png', 'imgBasename 未兼容反斜杠')

// adoptEngineKb 必须把引擎返回的绝对 img_path 折回相对路径
kb.adoptEngineKb({ problems: { chap01: [
  { id: 'chap01-01', content: '题', img_path: '/ws/kb/fig/a.png', page: '', related: '',
    type: '', solution: '', note: '' },
] } }, { onlyKind: 'problems' })
must(kb.books.problems.chapters[0].rows[0].img_path === 'fig/a.png',
  `adoptEngineKb 未归一 img_path：${kb.books.problems.chapters[0].rows[0].img_path}`)

/* ---------- F) 源码契约（防回归） ---------- */
const store = fs.readFileSync(join(appRoot, 'src/stores/kb.ts'), 'utf8')
must(!/引擎样式写回失败/.test(store),
  'store 仍把引擎失败拼进成功文案（应显式失败或显式降级）')
must(/isEngineNetworkError/.test(store), 'store 未按网络/拒绝分类处理写回失败')
const view = fs.readFileSync(join(appRoot, 'src/views/KbEditorView.vue'), 'utf8')
must(/saveOrExport[\s\S]{0,400}(window\.alert|❌)/.test(view), '视图未把写回失败显性化')

must(/selfcheck:d247/.test(String(pkg.scripts?.['selfcheck'] || '')), 'selfcheck 链未接入 d247')
must(!!pkg.scripts?.['selfcheck:d247'], 'package.json 缺少 selfcheck:d247')

// 「刷新后新题消失」的另外两条路径：重载/加章只改内存、不落 localStorage
must(/kb\.adoptEngineKb\(r\.kb\)[\s\S]{0,400}persistDebounced\(\)/.test(view),
  'reloadFromEngine 重载后未 persist（刷新会把重载的题丢掉）')
must(/kb\.addChapter[\s\S]{0,200}persist\(\)/.test(view),
  'addChapter 后未 persist')
must(/removeChapter[\s\S]{0,120}persist\(\)/.test(view),
  'removeChapter 后未 persist')
must(/persistError/.test(store) && /persistError/.test(view),
  '持久化失败未在 store/视图里显性化')
must(/figPersistError/.test(fs.readFileSync(join(appRoot, 'src/stores/settings.ts'), 'utf8')),
  '题图落盘失败未记录原因')

// 引擎侧写回不得持久化绝对路径（保护 CLI/AI agent/apply_related 所有调用方）
const kbIo = fs.readFileSync(join(appRoot, '..', 'engine/src/assist/files/kb_io.py'), 'utf8')
must(/_kb_relative_img_path/.test(kbIo), 'kb_io 写回未折回绝对 img_path')
must(/val = _kb_relative_img_path\(val, xlsx_path\.parent\)/.test(kbIo),
  'write_chapters_preserving 未在写盘前归一 img_path')
const kbSrc = fs.readFileSync(join(appRoot, 'src/lib/kb.ts'), 'utf8')
must(/export function imgBasename/.test(kbSrc) && /export function kbRelativeImgPath/.test(kbSrc),
  'lib/kb 缺少题图路径归一工具函数')

if (errors.length) {
  for (const e of errors) console.error(`✗ ${e}`)
  process.exit(1)
}
console.log('OK d247-kb-writeback-shape：错误分类 · 拒绝不落盘 · 无响应显式降级 · 数组形状 · 持久化失败可见')
