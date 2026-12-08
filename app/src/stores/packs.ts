import { defineStore } from 'pinia'
import { fetchPacks, savePack, type Pack } from '../lib/engineClient'
import { useSettingsStore } from './settings'

/** D89-N1：作业包 store —— 当前包 + 包列表。
 *  作业包 = 一次分层作业全部作业纸的集合（引用 padId，作业纸是唯一真源）。
 *  在线：读写引擎 <ws>/packs/；离线：退回 localStorage（仅本浏览器，界面提示）。 */

const LS_KEY = 'assignment-assistant.packs.v1'
const LS_PENDING_KEY = 'assignment-assistant.packs.pending.v1'

function loadLocal(): Pack[] {
  try { return JSON.parse(localStorage.getItem(LS_KEY) ?? '[]') as Pack[] } catch { return [] }
}

interface PendingPacks { saves: string[]; deletes: string[] }
function loadPending(): PendingPacks {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_PENDING_KEY) ?? '{}') as Partial<PendingPacks>
    return {
      saves: Array.isArray(raw.saves) ? raw.saves.map(String).filter(Boolean) : [],
      deletes: Array.isArray(raw.deletes) ? raw.deletes.map(String).filter(Boolean) : [],
    }
  } catch { return { saves: [], deletes: [] } }
}

/** 引擎返回的远端清单 + 本地尚未同步的作业包。本地待同步项优先，避免 refresh
 *  把离线期间新建/修改的包直接覆盖掉（这是此前“引擎一上线包就消失”的根因）。 */
function mergePacksPreservingPending(
  remote: Pack[], local: Pack[], pending: PendingPacks,
): Pack[] {
  const saves = new Set(pending.saves)
  const deletes = new Set(pending.deletes)
  const localById = new Map(local.map((p) => [p.id, p]))
  const out: Pack[] = []
  for (const p of remote) {
    if (deletes.has(p.id)) continue
    out.push(saves.has(p.id) ? (localById.get(p.id) ?? p) : p)
  }
  for (const p of local) {
    if (saves.has(p.id) && !out.some((x) => x.id === p.id)) out.push(p)
  }
  return out
}

export const usePackStore = defineStore('packs', {
  state: () => ({
    packs: loadLocal() as Pack[],
    currentId: '' as string,
    loaded: false as boolean,
    online: false as boolean,
    error: '' as string,
    /** 引擎离线期间保存过、尚未写盘的 packId；启动引擎后仍需教师再保存一次。 */
    pendingSaveIds: loadPending().saves as string[],
    /** 引擎离线期间删除的 packId；刷新时先压住远端旧副本，避免“删了又回来”。 */
    pendingDeleteIds: loadPending().deletes as string[],
  }),
  getters: {
    current(state): Pack | null {
      return state.packs.find((p) => p.id === state.currentId) || null
    },
    pendingSync(state): boolean {
      return state.pendingSaveIds.length > 0 || state.pendingDeleteIds.length > 0
    },
    pendingCount(state): number {
      return state.pendingSaveIds.length + state.pendingDeleteIds.length
    },
    /** 当前包内的作业纸引用（seq）；无包 → 空。 */
    currentPadRefs(state): { padId: string; tag: string }[] {
      const p = state.packs.find((x) => x.id === state.currentId)
      return (p?.pads ?? []).map((r) => ({ padId: r.padId, tag: r.tag ?? '' }))
    },
    /** D127：**当前包内的作业纸 JSON**（整班预览/出纸/批阅的唯一取题来源）。
     *
     *  与 `taskpad.savedJsons()`（全库）相对：同一 tag 在多个批次都有作业纸时，
     *  用全库按 tag 反推会**串到别的作业**。这里只返回当前包内、且确实存在的作业纸。
     *  包内声明的 tag 优先于作业纸自身的 `target_tag`（允许包内改绑定）。
     *  需要 taskpad store 的已保存清单，故用普通函数（非 getter，避免跨 store 的响应式陷阱）。
     */
  },
  actions: {
    persistLocal() {
      try {
        localStorage.setItem(LS_KEY, JSON.stringify(this.packs))
        localStorage.setItem(LS_PENDING_KEY, JSON.stringify({
          saves: this.pendingSaveIds, deletes: this.pendingDeleteIds,
        } satisfies PendingPacks))
      } catch { /* 容量/隐私降级 */ }
    },
    markPendingSave(id: string) {
      const pid = String(id || '').trim()
      if (!pid) return
      this.pendingDeleteIds = this.pendingDeleteIds.filter((x) => x !== pid)
      if (!this.pendingSaveIds.includes(pid)) this.pendingSaveIds.push(pid)
    },
    markPendingDelete(id: string) {
      const pid = String(id || '').trim()
      if (!pid) return
      this.pendingSaveIds = this.pendingSaveIds.filter((x) => x !== pid)
      if (!this.pendingDeleteIds.includes(pid)) this.pendingDeleteIds.push(pid)
    },
    clearPending(id: string) {
      const pid = String(id || '').trim()
      this.pendingSaveIds = this.pendingSaveIds.filter((x) => x !== pid)
      this.pendingDeleteIds = this.pendingDeleteIds.filter((x) => x !== pid)
    },
    mergeRemotePreservingPending(remote: Pack[]): Pack[] {
      return mergePacksPreservingPending(remote, this.packs, {
        saves: this.pendingSaveIds, deletes: this.pendingDeleteIds,
      })
    },
    async refresh(): Promise<Pack[]> {
      const settings = useSettingsStore()
      this.error = ''
      try {
        const r = await fetchPacks(settings.engineUrl, settings.engineToken)
        if (r && Array.isArray(r.packs)) {
          this.packs = this.mergeRemotePreservingPending(r.packs)
          this.loaded = true
          this.online = true
          this.persistLocal()
          if (this.pendingSync) {
            this.error = `有 ${this.pendingCount} 个本地作业包尚未同步到引擎；请重新保存后确认。`
          }
        }
        return this.packs
      } catch (e) {
        this.loaded = true
        this.online = false
        this.error = String((e as Error)?.message ?? e)
        return this.packs
      }
    },
    /** 保存/删除/重命名（在线写引擎；离线写本地）。 */
    async mutate(payload: {
      action?: 'save' | 'delete' | 'rename'; id: string; new_id?: string; pack?: Partial<Pack>
    }): Promise<{ ok: boolean; error?: string; offline?: boolean }> {
      const settings = useSettingsStore()
      // 乐观本地更新（离线也能用；在线随后以引擎为准覆盖）
      const applyLocal = () => {
        if (payload.action === 'delete') {
          this.packs = this.packs.filter((p) => p.id !== payload.id)
          if (this.currentId === payload.id) this.currentId = ''
        } else if (payload.action === 'rename') {
          const hit = this.packs.find((p) => p.id === payload.id)
          if (hit && payload.new_id) {
            hit.id = payload.new_id
            if (this.currentId === payload.id) this.currentId = payload.new_id
          }
        } else {
          const idx = this.packs.findIndex((p) => p.id === payload.id)
          const merged: Pack = { ...(payload.pack ?? {}), id: payload.id }
          if (idx >= 0) this.packs[idx] = { ...this.packs[idx], ...merged }
          else this.packs.push(merged)
        }
        this.persistLocal()
      }
      try {
        const r = await savePack(settings.engineUrl, settings.engineToken, payload)
        if (r && Array.isArray(r.packs)) {
          this.online = true
          this.clearPending(payload.id)
          if (payload.action === 'rename' && payload.new_id) this.clearPending(payload.new_id)
          this.packs = this.mergeRemotePreservingPending(r.packs)
          this.persistLocal()
          if (!this.currentId && this.packs.length === 1) this.currentId = this.packs[0].id
          return { ok: !!r.ok, error: r.error }
        }
        applyLocal()
        return { ok: true }
      } catch {
        // 保存绝不能静默假成功：本地清单继续可用，但必须让调用方显示“仅本机”。
        applyLocal()
        this.online = false
        if (payload.action === 'delete') this.markPendingDelete(payload.id)
        else {
          this.markPendingSave(payload.id)
          if (payload.action === 'rename' && payload.new_id) this.markPendingSave(payload.new_id)
        }
        this.persistLocal()
        return { ok: true, offline: true,
                 error: `引擎未连接（${useSettingsStore().engineUrl}）：已仅保存到本浏览器，启动引擎后请重新保存` }
      }
    },
    newPack(id: string): boolean {
      if (!id.trim()) return false
      if (!this.packs.some((p) => p.id === id)) {
        this.packs.push({ id, name: id, pads: [] })
        this.persistLocal()
      }
      this.currentId = id
      return true
    },
    select(id: string) {
      this.currentId = id
    },
    /** D127：当前包内的作业纸 JSON 列表（`{id, json, tag}`）。
     *  @param saved 全库已保存作业纸（来自 taskpad store）
     *  @returns 只含当前包内且存在的作业纸；另返回 dangling（包内引用但找不到的 padId）
     */
    /** D170-T8：可指定 packId（默认当前包）。
     *  班级页「关联作业包」后可直接预览整班，不必回作业纸设计页切换当前包。 */
    packPadJsons(saved: Array<{ id: string; json: string }>, packIdOverride = ''): {
      pads: Array<{ id: string; json: string; tag: string }>
      dangling: string[]
      packId: string
    } {
      const packId = String(packIdOverride || this.currentId || '')
      const refs = packIdOverride
        ? ((this.packs.find((p) => p.id === packId) as any)?.pads || [])
        : this.currentPadRefs
      if (!packId || !refs.length) return { pads: [], dangling: [], packId }
      const byId = new Map(saved.map((x) => [String(x.id), x]))
      const pads: Array<{ id: string; json: string; tag: string }> = []
      const dangling: string[] = []
      for (const r of refs) {
        const hit = byId.get(String(r.padId))
        if (!hit) { dangling.push(String(r.padId)); continue }
        let padTag = ''
        try { padTag = String((JSON.parse(hit.json) as { target_tag?: string })?.target_tag ?? '') } catch { padTag = '' }
        pads.push({ id: String(hit.id), json: hit.json, tag: String(r.tag || padTag || '') })
      }
      return { pads, dangling, packId }
    },
    addPad(padId: string, tag: string) {
      const p = this.packs.find((x) => x.id === this.currentId)
      if (!p) return
      if (!p.pads) p.pads = []
      if (!p.pads.some((r) => r.padId === padId)) p.pads.push({ padId, tag })
      this.persistLocal()
    },
    removePad(padId: string) {
      const p = this.packs.find((x) => x.id === this.currentId)
      if (!p || !p.pads) return
      p.pads = p.pads.filter((r) => r.padId !== padId)
      this.persistLocal()
    },
    setPadTag(padId: string, tag: string) {
      const p = this.packs.find((x) => x.id === this.currentId)
      const ref = p?.pads?.find((r) => r.padId === padId)
      if (ref) { ref.tag = tag; this.persistLocal() }
    },
    /** D91-M1：把某作业纸从当前包**移动**到目标包（从当前包移除引用 + 目标包加入引用）。 */
    async movePadToPack(padId: string, toPackId: string, tag = ''): Promise<{ ok: boolean; error?: string }> {
      const from = this.currentId
      if (!from || !toPackId || from === toPackId) return { ok: false, error: '目标包无效' }
      const src = this.packs.find((x) => x.id === from)
      const dst = this.packs.find((x) => x.id === toPackId)
      if (!src || !dst) return { ok: false, error: '作业包不存在' }
      src.pads = (src.pads ?? []).filter((r) => r.padId !== padId)
      if (!dst.pads) dst.pads = []
      if (!dst.pads.some((r) => r.padId === padId)) dst.pads.push({ padId, tag })
      this.persistLocal()
      const r1 = await this.mutate({ action: 'save', id: from, pack: src })
      const r2 = await this.mutate({ action: 'save', id: toPackId, pack: dst })
      return { ok: r1.ok && r2.ok, error: r1.error || r2.error }
    },
    /** D91-M1：**复制引用** —— 当前包保留，目标包加入同一 padId（改一处两包同步）。 */
    async copyPadRefToPack(padId: string, toPackId: string, tag = ''): Promise<{ ok: boolean; error?: string }> {
      const dst = this.packs.find((x) => x.id === toPackId)
      if (!dst || !toPackId) return { ok: false, error: '目标包无效' }
      if (!dst.pads) dst.pads = []
      if (!dst.pads.some((r) => r.padId === padId)) dst.pads.push({ padId, tag })
      this.persistLocal()
      const r = await this.mutate({ action: 'save', id: toPackId, pack: dst })
      return { ok: r.ok, error: r.error }
    },
  },
})
