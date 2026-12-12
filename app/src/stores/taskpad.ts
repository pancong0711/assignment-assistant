import { defineStore } from 'pinia'
import { usePackStore } from './packs'
import {
  defaultGrid, emptyTaskpad, parseTaskpad, serializeTaskpad, makeTaskpadId,
  chapLabelOfItems,
  type Taskpad, type TaskpadItem,
} from '../lib/taskpad'

/** 作业纸 store：当前正在设计的作业纸 + 已保存作业纸清单（library，localStorage）。 */

const LS_KEY = 'assignment-assistant.taskpads.v1'
const LS_PENDING_KEY = 'assignment-assistant.taskpads.pending.v1'

interface PersistedPad { id: string; json: string }

function loadSaved(): PersistedPad[] {
  try {
    const raw = localStorage.getItem(LS_KEY)
    return raw ? (JSON.parse(raw) as PersistedPad[]) : []
  } catch {
    return []
  }
}

function loadPendingIds(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_PENDING_KEY) ?? '[]')
    return Array.isArray(raw) ? raw.map(String).filter(Boolean) : []
  } catch { return [] }
}

export const useTaskpadStore = defineStore('taskpad', {
  state: () => ({
    current: emptyTaskpad() as Taskpad,
    saved: loadSaved() as PersistedPad[],
    /** 引擎离线时保存过的作业纸 id；再次保存成功后清除。 */
    pendingSaveIds: loadPendingIds() as string[],
  }),
  getters: {
    pendingSync(state): boolean { return state.pendingSaveIds.length > 0 },
    pendingCount(state): number { return state.pendingSaveIds.length },
  },
  actions: {
    persistPending() {
      try { localStorage.setItem(LS_PENDING_KEY, JSON.stringify(this.pendingSaveIds)) } catch { /* noop */ }
    },
    markPendingSave(id: string) {
      const pid = String(id || '').trim()
      if (pid && !this.pendingSaveIds.includes(pid)) this.pendingSaveIds.push(pid)
      this.persistPending()
    },
    clearPendingSave(id: string) {
      const pid = String(id || '').trim()
      this.pendingSaveIds = this.pendingSaveIds.filter((x) => x !== pid)
      this.persistPending()
    },
    reset() {
      this.current = emptyTaskpad()
    },
    /** 作业纸设计器：添加一个选题分组（kind+章+若干题号） */
    addItem(item: TaskpadItem) {
      const same = this.current.items.find(
        (i) => i.kb === item.kb && i.chap === item.chap && i.tag === item.tag,
      )
      if (same) {
        const ids = new Set([...same.ids, ...item.ids])
        same.ids = [...ids]
      } else {
        this.current.items.push({ ...item, ids: [...item.ids] })
      }
      // D82：id 仍是未选题占位（`-q-`）时，首次选题后用章节刷新，意义更明确。
      if (/-q-\d{3}$/.test(this.current.id)) {
        this.current.id = makeTaskpadId(undefined, chapLabelOfItems(this.current.items))
      }
    },
    removeItem(idx: number) {
      this.current.items.splice(idx, 1)
    },
    /** D82-B：分组顺序上移/下移 */
    moveItem(idx: number, dir: -1 | 1) {
      const j = idx + dir
      if (idx < 0 || j < 0 || idx >= this.current.items.length || j >= this.current.items.length) return
      const arr = this.current.items
      ;[arr[idx], arr[j]] = [arr[j], arr[idx]]
    },
    /** D109：从分组中移除**单个题号**（不是移除整张作业纸）。
     *  用途：某题预览异常（如公式/图被排版截断）时先摘掉、再重新加回以触发重排。 */
    removeId(itemIdx: number, idIdx: number) {
      const item = this.current.items[itemIdx]
      if (!item || idIdx < 0 || idIdx >= item.ids.length) return
      item.ids.splice(idIdx, 1)
    },
    /** D82-B：分组内题号顺序上移/下移 */
    moveId(itemIdx: number, idIdx: number, dir: -1 | 1) {
      const item = this.current.items[itemIdx]
      if (!item) return
      const j = idIdx + dir
      if (idIdx < 0 || j < 0 || idIdx >= item.ids.length || j >= item.ids.length) return
      ;[item.ids[idIdx], item.ids[j]] = [item.ids[j], item.ids[idIdx]]
    },
    setOrientation(orientation: 'portrait' | 'landscape') {
      this.current.layout.orientation = orientation
      const n = orientation === 'landscape' ? 2 : 1
      this.current.layout.per_page = n
      const g = defaultGrid(n)
      this.current.layout.grid_rows = g.rows
      this.current.layout.grid_cols = g.cols
    },
    setPerPage(v: number) {
      this.current.layout.per_page = v
      const g = defaultGrid(v)
      this.current.layout.grid_rows = g.rows
      this.current.layout.grid_cols = g.cols
    },
    /** D61：显式设置 rows×cols（UI 输入后调用；非法值由 resolveGrid/渲染层兜底）。 */
    setGridSize(rows: number, cols: number) {
      this.current.layout.grid_rows = rows
      this.current.layout.grid_cols = cols
    },
    /** 新建空作业纸，可选克隆当前版式/叶眉页脚/水印配置（D19 反馈第 3 项）。 */
    newPad(cloneStyle: boolean) {
      const cur = this.current
      const next = emptyTaskpad()
      if (cloneStyle) {
        next.layout = {
          orientation: cur.layout.orientation,
          per_page: cur.layout.per_page,
          grid_rows: cur.layout.grid_rows,
          grid_cols: cur.layout.grid_cols,
          header: { ...cur.layout.header },
          footer: { ...cur.layout.footer },
        }
        next.watermark = { ...cur.watermark, items: (cur.watermark.items ?? []).map((i) => ({ ...i })) }
      }
      this.current = next
    },
    /** 导出全部已保存作业纸的原始 JSON（清单导出 zip 用，保持落盘原文）。 */
    savedJsons(): Array<{ id: string; json: string }> {
      return this.saved.map((s) => ({ id: s.id, json: s.json }))
    },
    /** D91-M1：以某张已保存作业纸**另存为新作业纸**（新 id；用于"复制到其他包（深拷贝）"）。
     *  返回新 id；失败返回 ''。 */
    duplicateSavedAsNew(id: string): string {
      const entry = this.saved.find((s) => s.id === id)
      if (!entry) return ''
      try {
        const p = parseTaskpad(JSON.parse(entry.json))
        p.id = makeTaskpadId(undefined, chapLabelOfItems(p.items))
        this.saved.push({ id: p.id, json: serializeTaskpad(p) })
        localStorage.setItem(LS_KEY, JSON.stringify(this.saved))
        return p.id
      } catch {
        return ''
      }
    },
    addSavedRaw(id: string, json: string) {
      if (!this.saved.some((s) => s.id === id)) this.saved.push({ id, json })
      localStorage.setItem(LS_KEY, JSON.stringify(this.saved))
    },
    toJson(): string {
      return serializeTaskpad(this.current)
    },
    /** 保存当前作业纸：localStorage 恒写；引擎在线时再写 `<ws>/tasks/`。
     *  返回引擎落盘结果，调用方必须据此提示“仅本机/已写盘”，不能静默假成功。 */
    async saveToLibrary(): Promise<{ id: string; engineOk: boolean; error?: string; path?: string }> {
      const entry: PersistedPad = { id: this.current.id, json: this.toJson() }
      const exist = this.saved.findIndex((s) => s.id === entry.id)
      if (exist >= 0) this.saved[exist] = entry
      else this.saved.push(entry)
      localStorage.setItem(LS_KEY, JSON.stringify(this.saved))
      // D120-Q5：同时落盘 `<ws>/tasks/<padId>.taskpad.json` ——
      // 否则作业包（磁盘）只存 padId 引用，换浏览器/清缓存后变成悬空引用。
      const rep = await persistTaskpadToDisk(entry.json)
      if (rep.engineOk) this.clearPendingSave(entry.id)
      else this.markPendingSave(entry.id)
      return { id: entry.id, ...rep }
    },
    /** D162：从清单删除作业纸。
     *
     *  **同时**把该作业纸从所有作业包的引用里移除——否则作业包名后面的
     *  「N 张」计数不会减少（此前只删了清单记录，包内引用还在）。
     *  返回被影响的作业包 id 列表（供 UI 提示 / 便于测试）。
     */
    removeFromLibrary(id: string): string[] {
      this.saved = this.saved.filter((s) => s.id !== id)
      localStorage.setItem(LS_KEY, JSON.stringify(this.saved))
      const affected: string[] = []
      try {
        const packs = usePackStore()
        for (const pk of packs.packs as Array<{ id: string; pads?: Array<{ padId: string }> }>) {
          const before = (pk.pads || []).length
          pk.pads = (pk.pads || []).filter((r) => String(r.padId) !== String(id))
          if (pk.pads.length !== before) affected.push(pk.id)
        }
        if (affected.length) packs.persistLocal()
      } catch {
        /* 非浏览器环境（测试）忽略 */
      }
      return affected
    },
    openFromLibrary(id: string): boolean {
      const found = this.saved.find((s) => s.id === id)
      if (!found) return false
      this.current = parseTaskpad(JSON.parse(found.json))
      return true
    },
    /** D23 变体编排：改写已保存作业纸的 target_tag 绑定（'' = 清空，不写字段）。
     *  直接反序列化原文 → 覆盖 target_tag → 重序列化（保持其余 JSON 原样）。 */
    setSavedTargetTag(id: string, tag: string): boolean {
      const entry = this.saved.find((s) => s.id === id)
      if (!entry) return false
      try {
        const pad = parseTaskpad(JSON.parse(entry.json))
        pad.target_tag = tag || undefined
        entry.json = serializeTaskpad(pad)
      } catch {
        return false
      }
      if (this.current.id === id) this.current.target_tag = tag || undefined
      localStorage.setItem(LS_KEY, JSON.stringify(this.saved))
      return true
    },
    /** D91-M2：读某张已保存作业纸当前的 watermark.style_ref（矩阵用）。 */
    styleRefOf(id: string): string {
      if (this.current.id === id) return this.current.watermark.style_ref ?? ''
      const entry = this.saved.find((s) => s.id === id)
      if (!entry) return ''
      try {
        return parseTaskpad(JSON.parse(entry.json)).watermark.style_ref ?? ''
      } catch { return '' }
    },
    /** D89-N6：把某命名样式应用到选中的多张作业纸（写 watermark.style_ref）。返回成功数。 */
    applyWatermarkStyleRef(ids: string[], styleRef: string): number {
      let n = 0
      for (const id of ids) {
        const entry = this.saved.find((s) => s.id === id)
        if (!entry) continue
        try {
          const p = parseTaskpad(JSON.parse(entry.json))
          p.watermark = { ...p.watermark, style_ref: styleRef || undefined }
          entry.json = serializeTaskpad(p)
          n++
        } catch { /* 跳过损坏条目 */ }
        if (this.current.id === id) this.current.watermark.style_ref = styleRef || undefined
      }
      localStorage.setItem(LS_KEY, JSON.stringify(this.saved))
      return n
    },
    importJson(text: string): Taskpad {
      const pad = parseTaskpad(JSON.parse(text))
      this.current = pad
      return pad
    },
    /** D82：生成新的作业纸 id（年月日+章节+随机3位）；章节取当前选题的首个分组。 */
    renewId() {
      this.current.id = makeTaskpadId(undefined, chapLabelOfItems(this.current.items))
    },
  },
})

/* ---------------- D120：作业纸落盘（<ws>/tasks/<padId>.taskpad.json） ---------------- */

/** 落盘最近一次结果（供 UI/体检展示）。 */
let lastTaskpadPersist = ''
export function lastTaskpadPersistMessage(): string { return lastTaskpadPersist }

async function persistTaskpadToDisk(
  jsonText: string,
): Promise<{ engineOk: boolean; error?: string; path?: string }> {
  let engineUrl = ''
  try {
    const { useSettingsStore } = await import('./settings')
    const { saveTaskpadToEngine } = await import('../lib/engineClient')
    const st = useSettingsStore()
    engineUrl = st.engineUrl
    const pad = JSON.parse(jsonText) as Record<string, unknown>
    const rep = await saveTaskpadToEngine(st.engineUrl, st.engineToken, pad)
    if (rep?.ok) {
      lastTaskpadPersist = `已落盘 ${rep.path}`
      return { engineOk: true, path: String(rep.path || '') }
    }
    const error = String(rep?.error || '引擎未连接')
    lastTaskpadPersist = `未落盘：${error}（作业纸已保存在浏览器 localStorage）`
    return { engineOk: false, error }
  } catch (e) {
    // fetch 层失败时不要只留下浏览器裸的 Failed to fetch。
    const error = `引擎未连接（${engineUrl || '未知地址'}）：${String((e as Error)?.message || e)}`
    lastTaskpadPersist = `未落盘：${error}（作业纸已保存在浏览器 localStorage）`
    return { engineOk: false, error }
  }
}
