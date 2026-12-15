import { defineStore } from 'pinia'
import {
  KB_KINDS, emptyRow, kbRelativeImgPath,
  type KbBook, type KbKind, type KbRow,
} from '../lib/kb'
import { readKbXlsx, writeKbXlsx } from '../lib/kbXlsx'
import { downloadData, pickDirectory } from '../lib/fsAccess'
import { demoBooks } from '../demo/demoData'
import { fetchKbSolutionIndex, solutionScopeKey, type KbSolutionEntry } from '../lib/engineClient'
import { pickEffectiveSolution, type SolutionLike } from '../lib/sheetHtml'

/** 题库 store：浏览器内存中的 kb（xlsx = source of truth，docs/05-D3）。
 *  读：教师上传 xlsx / 加载合成示例 / zip 导入；
 *  写：File System Access API 原地写回（Chrome/Edge），不可用时导出文件（D11 降级）。
 *  TODO(阶段3+)：companion 模式下可委托 engine `assist kb` 写回并自动 .history/ 快照。 */

interface PersistedKb {
  books: KbBook[]
  savedAt: string
}

const LS_KEY = 'assignment-assistant.kb.v1'

function emptyBooks(): Record<KbKind, KbBook> {
  const out = {} as Record<KbKind, KbBook>
  for (const k of KB_KINDS) out[k] = { kind: k, chapters: [] }
  return out
}

function demoBooksFactory(): Record<KbKind, KbBook> {
  const out = emptyBooks()
  for (const b of demoBooks) out[b.kind] = b
  return out
}

function fromPersisted(raw: string): Record<KbKind, KbBook> | null {
  try {
    const obj = JSON.parse(raw) as PersistedKb
    if (!Array.isArray(obj.books)) return null
    const books = emptyBooks()
    for (const b of obj.books) {
      if ((KB_KINDS as readonly string[]).includes(b.kind)) books[b.kind] = b
    }
    return books
  } catch {
    return null
  }
}

function kindFromXlsxName(fname: string): KbKind | null {
  const stem = fname.replace(/\.xlsx$/i, '')
  const kinds = KB_KINDS as readonly string[]
  if (kinds.includes(stem)) return stem as KbKind
  for (const k of kinds) {
    if (stem === `${k}-example` || stem === `example-${k}`) return k as KbKind
  }
  return null
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result ?? ''))
    r.onerror = () => reject(r.error)
    r.readAsDataURL(file)
  })
}

const FIG_EXTS = /[.](png|jpe?g|webp|gif|bmp)$/i

async function collectFigFiles(dir: FileSystemDirectoryHandle, acc: File[], limit = 500, depth = 0): Promise<void> {
  if (depth > 4 || acc.length >= limit) return
  // @ts-expect-error values() 在部分 TS lib 中缺失
  for await (const entry of dir.values()) {
    if (acc.length >= limit) return
    if (entry.kind === 'file') {
      if (FIG_EXTS.test(entry.name)) {
        try { acc.push(await (entry as FileSystemFileHandle).getFile()) } catch { /* skip */ }
      }
    } else if (depth < 4) {
      await collectFigFiles(entry as FileSystemDirectoryHandle, acc, limit, depth + 1)
    }
  }
}

export const useKbStore = defineStore('kb', {
  state: () => ({
    // 初始：无任何本地记录时自动载入合成示例（快速上手体验；载入教师数据后即被替换）
    books: fromPersisted(localStorage.getItem(LS_KEY) ?? '') ?? demoBooksFactory(),
    /** 数据来源标记（用于界面提示） */
    origin: 'none' as 'none' | 'demo' | 'file' | 'zip' | 'fs',
    savedAt: '',
    /** 已连接的 kb 所在目录句柄名字（句柄本体存内存，不序列化） */
    fsDirName: '' as string,
    dirty: false,
    /** D248：题库数据代际号。每次「整批换数据」（引擎重载 / 载入 xlsx / 载入示例 /
     *  连接 workspace）自增；启动时异步的 workspace 扫描用它判断"读盘期间用户是否已
     *  载入过更新数据"，避免慢速 FSA 读取完成后把引擎重载的题又覆盖回去。 */
    dataRev: 0,
    /** D247：最近一次 localStorage 持久化失败的原因（空=正常）。
     *  教师反馈「加过题目刷新就没了」的直接成因：persist() 过去把配额超限
     *  静默吞掉，内存里改了但浏览器没记住 → 刷新回滚；而「从引擎重载题库」
     *  读的是磁盘 xlsx，于是看起来"引擎有、页面没有"。这里必须让它可见。 */
    persistError: '' as string,
    /** D100-T6：题库 solution 版本库「生效答案」索引（qid → {text, from, version, ...}）。
     *  来源 = 引擎 `GET /kb/solutions`（批量）；引擎离线时为空 → 全部回落 xlsx `solution` 列。
     *  不持久化（每次刷新重拉，避免 xlsx 与版本库长期漂移）。 */
    solIndex: {} as Record<string, KbSolutionEntry>,
    /** D110：按 `kb__chap__qid` 精确索引（跨章同号题的正确答案；优先于 solIndex）。 */
    solIndexByKey: {} as Record<string, KbSolutionEntry>,
    /** D100-T6：索引刷新次数（预览 computed 依赖它 → AI 作答完成后能立即重算）。 */
    solutionsRev: 0,
    /** 索引最近一次成功/失败的状态文案（供设置/题库页展示）。 */
    solutionsMsg: '' as string,
  }),
  getters: {
    allBooks(state): KbBook[] {
      return KB_KINDS.map((k) => state.books[k])
    },
    book(state): (kind: KbKind) => KbBook {
      return (kind) => state.books[kind]
    },
    hasData(state): boolean {
      return KB_KINDS.some((k) => state.books[k].chapters.length > 0)
    },
    /** D100-T6：生效答案解析器（供 `expandPadItems` 注入）。
     *  pinned 版 > 最新版 > xlsx `solution` 列 fallback，语义同引擎 `effective_solution`。 */
    effectiveSolution(state): (qid: string, fallback: string,
                                scope?: { kb?: string; chap?: string }) => SolutionLike {
      return (qid, fallback, scope) => {
        // 批量索引条目本身已是"生效版"（引擎 effective_solution 同语义）；
        // pickEffectiveSolution 对扁平条目会补全 version（field=id）并保留 from/pinned。
        // D110：先按 (kb, chap, qid) 精确命中，再回落按 qid 的旧索引
        // （旧索引在跨章同号时带 ambiguous 标记，此时不应盲用）。
        const key = solutionScopeKey(qid, scope?.kb, scope?.chap)
        const scoped = state.solIndexByKey[key]
        if (scoped && String(scoped.text ?? '').trim()) return pickEffectiveSolution(scoped, fallback)
        const hit = state.solIndex[String(qid)]
        if (hit && String(hit.text ?? '').trim() && !hit.ambiguous) {
          return pickEffectiveSolution(hit, fallback)
        }
        return pickEffectiveSolution(null, fallback)
      }
    },
    /** 某题是否已有版本库记录（题库表格摘要用）。D110：可按作用域精确查。 */
    solutionOf(state): (qid: string, scope?: { kb?: string; chap?: string }) => KbSolutionEntry | undefined {
      return (qid, scope) => {
        const key = solutionScopeKey(qid, scope?.kb, scope?.chap)
        return state.solIndexByKey[key] ?? state.solIndex[String(qid)]
      }
    },
    /** 全库题目的扁平索引（供设计器选题） */
    allRows(state): Array<{ kind: KbKind; chap: string; row: KbRow }> {
      const out: Array<{ kind: KbKind; chap: string; row: KbRow }> = []
      for (const k of KB_KINDS) {
        for (const ch of state.books[k].chapters) {
          for (const row of ch.rows) out.push({ kind: k, chap: ch.name, row })
        }
      }
      return out
    },
  },
  actions: {
    /** 载入合成示例（占位合成题，不含任何真实数据） */
    loadDemo() {
      const books = emptyBooks()
      for (const b of demoBooks) books[b.kind] = b
      this.books = books
      this.origin = 'demo'
      this.dirty = true
      this.dataRev += 1
    },
    clearAll() {
      this.books = emptyBooks()
      this.origin = 'none'
      this.dirty = false
      this.dataRev += 1
      localStorage.removeItem(LS_KEY)
    },
    /** 读取教师选择的 xlsx 文件（File input 方式，Firefox/Safari 亦可） */
    async loadXlsxFile(file: File): Promise<{ ok: boolean; message: string }> {
      const kind = kindFromXlsxName(file.name)
      if (!kind) {
        return { ok: false, message: `无法从文件名识别 kind（${file.name}）。请使用 problems.xlsx / problems-example.xlsx 等命名。` }
      }
      const book = await readKbXlsx(file, kind)
      this.books[kind] = book
      this.origin = 'file'
      this.dirty = true
      this.dataRev += 1
      this.persist()
      return { ok: true, message: `已读入 ${kind}：${book.chapters.length} 个 sheet（章），共 ${book.chapters.reduce((n, c) => n + c.rows.length, 0)} 题。` }
    },
    async loadXlsxData(data: ArrayBuffer, kind: KbKind, origin: 'file' | 'zip' = 'file') {
      this.books[kind] = await readKbXlsx(data, kind)
      this.origin = origin
      this.dirty = true
      this.dataRev += 1
      this.persist()
    },
    /** D83-1：启动/刷新时恢复 workspace —— 恢复句柄 + 权限，成功后自动重扫 kb/*.xlsx 与 kb/fig。
     *  返回 { restored, needPermission, loaded } 供设置页展示状态。 */
    async restoreWorkspace(): Promise<{ restored: boolean; needPermission: boolean; loaded: string[] }> {
      const empty = { restored: false, needPermission: false, loaded: [] as string[] }
      try {
        const { loadDirHandle, ensureDirPermission } = await import('../lib/dirHandleStore')
        const h = await loadDirHandle()
        if (!h) return empty
        const ok = await ensureDirPermission(h)
        if (!ok) return { restored: false, needPermission: true, loaded: [] }
        setKbDirHandle(h)
        this.fsDirName = h.name
        // D248：启动时异步扫描——若期间用户已从引擎重载题库，不得用旧盘覆盖
        const r = await this.loadWorkspaceKbFiles(h, { guard: true })
        return { restored: true, needPermission: false, loaded: r.loaded }
      } catch { return empty }
    },
    async connectWorkspaceDir(): Promise<boolean> {
      const dir = await pickDirectory()
      if (!dir) return false
      // D120-Q1：必须是 **workspace 根**（内含 kb/）。
      // 旧实现把「题库目录」和「workspace 根」当同一个句柄用，
      // 导致 roster 被写进 <ws>/kb/classes/（引擎读不到 → AI 批阅报"名单 0 人"）。
      const hasKb = await dirHasSubdir(dir, 'kb')
      if (!hasKb) {
        this.savedAt = ''
        this.origin = this.origin === 'none' ? 'none' : this.origin
        // 用 fsDirName 传递错误提示（视图层会读它展示）
        this.fsDirName = ''
        throw new Error(
          `所选目录不是 workspace 根（未找到 kb/ 子目录）：${dir.name}。` +
          '请选择包含 kb/、classes/ 的上级目录，而不是 kb/ 本身。',
        )
      }
      await connectKbDir(dir)
      this.fsDirName = dir.name
      this.origin = this.origin === 'none' ? 'fs' : this.origin
      await this.loadWorkspaceKbFiles(dir)
      return true
    },
    /** D82：从 workspace/kb 目录读取所有可识别的 xlsx（支持多个 xlsx）。
     *  D248：
     *   - `guard=true`（启动自动恢复用）：先全部读完再一次性应用；若读盘期间
     *     `dataRev` 变了（用户已从引擎重载/载入过别的题库），**放弃覆盖**，
     *     防止慢速 FSA 扫描把刚载入的题又冲掉；
     *   - 题图批量入库 + 只落盘一次（旧实现每张图都序列化整个 figAssets 写
     *     localStorage：O(n²) 且中途配额失败会留下半套素材）。 */
    async loadWorkspaceKbFiles(
      dirHandle: FileSystemDirectoryHandle,
      opts: { guard?: boolean } = {},
    ): Promise<{ ok: boolean; loaded: string[]; skipped: string[]; cancelled?: boolean }> {
      const rev0 = this.dataRev
      const skipped: string[] = []
      let kbDir: FileSystemDirectoryHandle | null = null
      try { kbDir = await dirHandle.getDirectoryHandle('kb') } catch { kbDir = null }
      const roots = kbDir ? [kbDir] : [dirHandle]
      const files: File[] = []
      for (const root of roots) {
        // @ts-expect-error FileSystemDirectoryHandle.values 在部分 TS lib 中缺失
        for await (const entry of root.values()) {
          const e = entry as FileSystemFileHandle
          if (e.kind !== 'file' || !/\.xlsx$/i.test(e.name)) continue
          const kind = kindFromXlsxName(e.name)
          if (!kind) { skipped.push(e.name); continue }
          try { files.push(await e.getFile()) } catch { skipped.push(e.name) }
        }
      }
      // exact 文件名优先于 -example
      files.sort((a, b) => {
        const ae = /-example\.xlsx$/i.test(a.name) || /^example-/.test(a.name)
        const be = /-example\.xlsx$/i.test(b.name) || /^example-/.test(b.name)
        return Number(ae) - Number(be)
      })
      // 先读完全部 xlsx（await 期间可能发生引擎重载）
      const parsed: Array<{ kind: KbKind; fname: string; book: KbBook }> = []
      for (const f of files) {
        const kind = kindFromXlsxName(f.name)
        if (!kind) continue
        try {
          parsed.push({ kind, fname: f.name, book: await readKbXlsx(f, kind) })
        } catch { skipped.push(f.name) }
      }
      const loaded: string[] = []
      // 期间用户已手动载入（如「从引擎重载题库」）→ 保留用户的数据，不覆盖 xlsx；
      // 但题图扫描仍要继续（引擎重载后的题目同样需要 figAssets 才能显示题图）。
      const cancelled = Boolean(opts.guard && this.dataRev !== rev0)
      if (!cancelled) {
        for (const p of parsed) {
          this.books[p.kind] = p.book
          loaded.push(`${p.kind}(${p.fname})`)
        }
        if (loaded.length) this.dataRev += 1
        this.origin = loaded.length ? 'fs' : this.origin
        if (loaded.length) this.persist()
      }
      // D82：自动扫描 kb/fig（或根 fig）图片 → settings.figAssets，用于缩略图/预览
      try {
        const figDirs: FileSystemDirectoryHandle[] = []
        for (const base of [kbDir, dirHandle]) {
          if (!base) continue
          for (const name of ['fig', 'figs']) {
            try { figDirs.push(await base.getDirectoryHandle(name)) } catch { /* continue */ }
          }
        }
        const figFiles: File[] = []
        for (const d of figDirs) await collectFigFiles(d, figFiles, 500)
        if (figFiles.length) {
          const { useSettingsStore } = await import('./settings')
          const settings = useSettingsStore()
          const batch: Record<string, string> = {}
          for (const f of figFiles) {
            if (f.size > 5 * 1024 * 1024) continue
            try { batch[f.name] = await fileToDataUrl(f) } catch { /* skip */ }
          }
          // D248：批量入库（内容一致自动跳过），只写一次 localStorage
          settings.ingestFigAssets(batch)
          loaded.push(`fig×${figFiles.length}`)
        }
      } catch { /* 图库扫描失败不影响 xlsx 读取 */ }
      return { ok: loaded.length > 0, loaded, skipped, cancelled }
    },
    /** D82：示例数据导出为 <kind>-example.xlsx。 */
    downloadExample(kind: KbKind) {
      const bin = writeKbXlsx(this.books[kind])
      downloadData(bin, `${kind}-example.xlsx`,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    },
    /** 章级操作 */
    addChapter(kind: KbKind, name: string) {
      const n = name.trim()
      if (!n) return
      if (this.books[kind].chapters.some((c) => c.name === n)) return
      this.books[kind].chapters.push({ name: n, rows: [] })
      this.dirty = true
    },
    removeChapter(kind: KbKind, name: string) {
      const b = this.books[kind]
      b.chapters = b.chapters.filter((c) => c.name !== name)
      this.dirty = true
    },
    renameChapter(kind: KbKind, oldName: string, newName: string) {
      const c = this.books[kind].chapters.find((x) => x.name === oldName)
      if (!c) return
      c.name = newName
      this.dirty = true
    },
    addRow(kind: KbKind, chap: string) {
      const c = this.books[kind].chapters.find((x) => x.name === chap)
      if (!c) return
      c.rows.push({ ...emptyRow(`NEW-${c.rows.length + 1}`) })
      this.dirty = true
    },
    removeRow(kind: KbKind, chap: string, idx: number) {
      const c = this.books[kind].chapters.find((x) => x.name === chap)
      if (!c) return
      c.rows.splice(idx, 1)
      this.dirty = true
    },
    touch() {
      this.dirty = true
    },
    /** D162：用引擎侧的题库覆盖本地（把 AI 写回的 related 拉回前端）。
     *
     *  引擎返回结构：`{kind: {chap: [row...]}}`，这里转换成内部 `books[]`。
     *  返回导入的题目总数。
     */
    adoptEngineKb(
      raw: Record<string, Record<string, any[]>>,
      opts: { onlyKind?: string } = {},
    ): number {
      /** D170-T2：**只替换指定 kind**（教师通常只看一个题库）。
       *
       *  此前整体替换 `this.books` 并同步 `persist()`：题库几千行时
       *  Vue 响应式重建整棵树 + localStorage 同步写 → **主线程阻塞数十秒**，
       *  教师看到的就是"点重载后页面卡死"，并误以为知识点没写进去。
       *
       *  现在：
       *  - `onlyKind` 有值 → 只替换该 kind，其它 kind 原样保留（默认用法）；
       *  - 无值 → 保留旧行为（全部替换），但走**同一套**轻量构造；
       *  - `persist()` 交给调用方**防抖**，不在这里同步阻塞。
       */
      const allKinds = Object.keys(raw || {})
      const kinds = opts.onlyKind
        ? allKinds.filter((k) => k === opts.onlyKind)
        : allKinds
      let total = 0
      const build = (kind: string): KbBook => {
        const chapters = Object.entries(raw[kind] || {}).map(([name, rows]) => {
          total += (rows || []).length
          return {
            name,
            rows: (rows || []).map((r: any) => ({
              id: String(r.id ?? ''),
              content: String(r.content ?? ''),
              // D247：引擎 read_xlsx 会返回绝对题图路径 → 折回 `<kb>/` 相对路径
              img_path: kbRelativeImgPath(String(r.img_path ?? '')),
              page: String(r.page ?? ''),
              related: String(r.related ?? ''),
              type: String(r.type ?? ''),
              solution: String(r.solution ?? ''),
              note: String(r.note ?? ''),
            })),
          }
        })
        return { kind: kind as KbKind, chapters }
      }
      // 注意：运行时 `books` 是 `Record<kind, KbBook>`（见 allBooks getter），
      // 尽管 state 声明写成了 `KbBook[]`。
      const bag = this.books as unknown as Record<string, KbBook>
      if (opts.onlyKind) {
        bag[opts.onlyKind] = build(opts.onlyKind)
      } else {
        for (const k of kinds) bag[k] = build(k)
      }
      this.savedAt = new Date().toISOString()
      this.dirty = false
      this.dataRev += 1
      return total
    },
    /** D100-T6：从引擎拉全库生效答案索引（幂等；引擎离线 → 清空索引并回落 xlsx 列）。 */
    async refreshSolutions(): Promise<{ ok: boolean; count: number; message: string }> {
      const { useSettingsStore } = await import('./settings')
      const settings = useSettingsStore()
      const r = await fetchKbSolutionIndex(settings.engineUrl, settings.engineToken)
      const eff = r.effective ?? {}
      this.solIndex = eff
      this.solIndexByKey = r.effectiveByKey ?? {}
      this.solutionsRev += 1
      const ok = r.ok !== false && !!r.effective
      this.solutionsMsg = ok
        ? `已载入 ${Object.keys(eff).length} 题生效答案（引擎版本库）`
        : '引擎离线或未启用版本库：参考答案回落题库 solution 列'
      return { ok, count: Object.keys(eff).length, message: this.solutionsMsg }
    },
    /** D100-T6：本地已知变更（AI 作答完成 / 手动追加·置顶·删除版本）后刷新索引。 */
    async bumpSolutions(): Promise<void> {
      try { await this.refreshSolutions() } catch { /* 引擎离线：保持旧索引/xlsx 回落 */ }
    },
    rowText(kind: KbKind, chap: string, id: string): string {
      const c = this.books[kind]?.chapters.find((x) => x.name === chap)
      const r = c?.rows.find((x) => x.id === id)
      return r ? r.content : ''
    },
    /** 内存 → xlsx 二进制（zip 导出用） */
    exportBinaries(): Partial<Record<KbKind, ArrayBuffer>> {
      const out: Partial<Record<KbKind, ArrayBuffer>> = {}
      for (const k of KB_KINDS) {
        if (this.books[k].chapters.length) out[k] = writeKbXlsx(this.books[k])
      }
      return out
    },
    downloadKind(kind: KbKind, suffix = '') {
      const bin = writeKbXlsx(this.books[kind])
      downloadData(bin, `${kind}${suffix}.xlsx`,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    },
    /** 写回顺序（B4 / D247）：
     *  ① 引擎在线 → POST /kb/write，openpyxl 原位改值保留样式 + .history 快照；
     *  ② **引擎明确拒绝**（4xx/5xx，带 error 文案）→ 直接返回错误，不再悄悄降级：
     *     旧实现把失败拼进成功文案里，教师以为样式保住了，实际被 SheetJS 纯数据覆盖，
     *     字体/边框/列宽全丢（现场「写回后题图/排版不对」的成因之一）；
     *  ③ 仅当引擎根本没连上（网络层失败 / 状态过期）才回退 File System Access 原地写；
     *  ④ 再不行下载文件（D11 降级）。
     *  translation 是中文例外表，PWA 读到的是合成后的通用 KbBook，暂不走样式写回。 */
    async saveKind(kind: KbKind): Promise<string> {
      let engineNote = ''
      if (kind !== 'translation') {
        const { useSettingsStore } = await import('./settings')
        const settings = useSettingsStore()
        // D247：onMounted 的 ping 可能已过时（引擎刚起/刚重启）——离线时先补一次握手，
        // 避免明明能样式写回却走了丢数据的纯数据通道。
        if (!settings.engineOnline) await settings.pingEngine()
        if (settings.engineOnline) {
          const { isEngineNetworkError, writeKbViaEngine } = await import('../lib/engineClient')
          try {
            const r = await writeKbViaEngine(
              settings.engineUrl, settings.engineToken, kind, this.books[kind].chapters,
            )
            this.savedAt = new Date().toLocaleTimeString()
            this.dirty = false
            this.persistDebounced()   // D247：磁盘已是最新，同步刷一次本地缓存
            return `已通过引擎样式保留写回 ${r.path}`
              + `（${r.chapters} 章 / ${r.rows} 题，写前自动 .history 快照）`
          } catch (e) {
            const err = e as Error
            if (!isEngineNetworkError(err)) {
              // 引擎明确拒绝：不落盘，把原因原样交给教师（数据仍在内存/localStorage）
              return `❌ 引擎写回被拒绝：${err.message}`
                + '\n题目仍保存在浏览器内存中（未落盘、样式未被覆盖）。'
                + '可在「设置中心」检测在线/更新引擎后重试，或改用下面的目录写回。'
            }
            engineNote = `；⚠ 引擎无响应（${err.message}），已降级为纯数据写回（会丢失 xlsx 样式）`
          }
        }
      }
      const bin = writeKbXlsx(this.books[kind])
      const dirHandle = getKbDirHandle()
      if (dirHandle) {
        // D221：自动识别“连的是 workspace 根 还是 kb 目录本身”，避免写到 kb/kb/。
        const { listDirEntryNames, readFileInDir, writeFileInDir } = await import('../lib/fsAccess')
        const { resolveKbWriteTarget, historyBackupPath, historyStamp } =
          await import('../lib/kbLayout')
        const rootNames = await listDirEntryNames(dirHandle)
        const target = resolveKbWriteTarget(this.fsDirName, rootNames, kind)
        // D221：写前备份旧文件到 <kb>/.history/<ts>/（引擎路径本来就有快照，
        // File System Access 回退路径此前没有 —— 覆盖即丢失）。
        let backupNote = ''
        try {
          const oldFile = await readFileInDir(dirHandle, target.path)
          if (oldFile) {
            const stamp = historyStamp()
            const bak = historyBackupPath(target.kbDir, kind, stamp)
            await writeFileInDir(dirHandle, bak, await oldFile.arrayBuffer())
            backupNote = `（旧文件已备份到 ${bak}）`
          }
        } catch (e) {
          backupNote = `（旧文件备份失败：${(e as Error).message}；已继续写回）`
        }
        await writeFileInDir(dirHandle, target.path, bin)
        this.savedAt = new Date().toLocaleTimeString()
        this.dirty = false
        this.persistDebounced()
        return `已写回 ${this.fsDirName}/${target.path}${backupNote}${engineNote}`
      }
      this.downloadKind(kind)
      return `当前浏览器不支持原地写回，已导出 ${kind}.xlsx（可用其替换本地文件；或改用 Chrome/Edge 获得直接写回）${engineNote}`
    },
    persist() {
      const data: PersistedKb = { books: this.allBooks, savedAt: new Date().toISOString() }
      try {
        localStorage.setItem(LS_KEY, JSON.stringify(data))
        this.savedAt = data.savedAt
        this.persistError = ''
      } catch (e) {
        // D247：不再静默——记下原因（配额超限 / 隐私模式），界面据此提示教师写回落盘。
        const name = String((e as Error)?.name || '')
        this.persistError = /quota/i.test(name + ' ' + String((e as Error)?.message || ''))
          ? '浏览器本地存储已满（题库过大）：本次修改只在本页内存中，刷新会丢失，请尽快「写回 xlsx」落盘。'
          : `浏览器未能记住题库（${name || String(e)}）：可能是隐私模式，刷新会丢失，请写回 xlsx。`
      }
    },
    /** D170-T2：**防抖持久化** —— 大题库同步写 localStorage 会卡住主线程。
     *  重载/批量导入后用这个；编辑类操作仍用 persist()（数据量小、要求即时）。 */
    persistDebounced(delayMs = 400) {
      type T = ReturnType<typeof setTimeout>
      const g = globalThis as unknown as { __kbPersistTimer?: T }
      if (g.__kbPersistTimer) clearTimeout(g.__kbPersistTimer)
      g.__kbPersistTimer = setTimeout(() => {
        g.__kbPersistTimer = undefined
        try { this.persist() } catch { /* 配额/隐私模式：忽略 */ }
      }, delayMs)
    },
    /** D248：立刻落盘挂起的防抖写入（离开题库编辑器/切页时调用，避免刷新丢刚才的改动）。 */
    flushPersist() {
      type T = ReturnType<typeof setTimeout>
      const g = globalThis as unknown as { __kbPersistTimer?: T }
      if (g.__kbPersistTimer) {
        clearTimeout(g.__kbPersistTimer)
        g.__kbPersistTimer = undefined
      }
      this.persist()
    },
    /** 从 localStorage 恢复题库。
     *  D248：**默认只在内存为空时恢复**（force=true 才允许覆盖）。
     *  旧实现无条件 `this.books = books` —— 题库编辑器每次切回来（组件重挂载）都会
     *  用它覆盖内存，导致「从引擎重载题库」后切到作业纸设计再切回来，刚载入的题
     *  全被旧快照冲掉（防抖窗口内、或配额写失败时必然复现）。 */
    restorePersisted(force = false): boolean {
      if (!force && this.hasData) return false
      const raw = localStorage.getItem(LS_KEY)
      if (!raw) return false
      const books = fromPersisted(raw)
      if (!books) return false
      this.books = books
      this.origin = 'file'
      this.dataRev += 1
      return this.hasData
    },
  },
})

// 目录句柄不进 reactive 序列化（handle 无法结构化克隆），挂在 store 外部
const moduleAny = useKbStore as unknown as { _dirHandle?: FileSystemDirectoryHandle }
export function setKbDirHandle(handle: FileSystemDirectoryHandle | undefined) {
  moduleAny._dirHandle = handle
}

/** D55/H1：连接 workspace 目录（设置句柄 + IndexedDB 持久化，刷新后自动恢复）。 */
export async function connectKbDir(handle: FileSystemDirectoryHandle): Promise<void> {
  setKbDirHandle(handle)
  try {
    const { saveDirHandle } = await import('../lib/dirHandleStore')
    await saveDirHandle(handle)
  } catch { /* 降级：仅会话内有效 */ }
}

/** D55/H1：启动时恢复 workspace 句柄（IDB → 权限检查/请求）；返回是否恢复成功。 */
export async function restoreKbDir(): Promise<boolean> {
  try {
    const { loadDirHandle, ensureDirPermission } = await import('../lib/dirHandleStore')
    const h = await loadDirHandle()
    if (!h) return false
    if (await ensureDirPermission(h)) { setKbDirHandle(h); return true }
    return false
  } catch { return false }
}
/** D120：目录下是否存在指定子目录（workspace 根校验用）。 */
async function dirHasSubdir(dir: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  try {
    await dir.getDirectoryHandle(name)
    return true
  } catch {
    return false
  }
}

export function getKbDirHandle(): FileSystemDirectoryHandle | undefined {
  return moduleAny._dirHandle
}
