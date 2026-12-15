/** 引擎（assist serve）HTTP 客户端 —— 阶段4a 体检真接入（docs/05-D2/D5/D13）。
 *
 * 契约（父代理提供，engine 侧并线实现）：
 * - GET {engineAddr}/doctor
 *   → { ok: bool, engine: { version, workspace },
 *       checks: [{ name, status: "green"|"yellow"|"red", detail? }] }
 *   检查项为 `assist doctor` 子集：uv / 依赖 / 字体 / TeX(可选黄) /
 *   kb 存在 / settings.local.json 存在。
 * - GET {engineAddr}/status
 *   → { name: "assist-engine", version, workspace: bool }
 *
 * 引擎未在线（fetch 失败/超时）时调用方显示"引擎未在线"降级态，
 * 不得弹错误横幅阻断静态功能（D13：不整体置灰）。
 */

export const DEFAULT_ENGINE_ADDR = 'http://127.0.0.1:8601'

export type DoctorStatus = 'green' | 'yellow' | 'red'

export interface DoctorCheck {
  id?: string
  name: string
  status: DoctorStatus
  detail?: string
  fix?: { type?: string; install?: string }
}

/** R1.3：POST /install/<item> 发起安装任务（返回 job_id），SSE/轮询 /jobs/<id>。 */
export async function startInstall(engineAddr: string, item: string,
                                   token?: string): Promise<string> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, `/install/${item}`, token),
                          { method: 'POST' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const o = (await res.json()) as { job_id: string }
  return o.job_id
}

/** D64 §22.1：POST /restart —— 引擎进程自愈重启（旧进程 execv 新代码）。
 *  返回 true=重启请求已受理；随后引擎会有 <1s 的断流，调用方应轮询 /status 等回线。 */
export async function restartEngine(engineAddr: string, token?: string): Promise<boolean> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/restart', token), { method: 'POST' })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const o = (await res.json()) as { error?: string; hint?: string }
      if (o?.error) detail = o.error
      if (o?.hint) detail += `（${o.hint}）`
    } catch { /* 保留 HTTP 状态 */ }
    throw new Error(detail)
  }
  const o = (await res.json()) as { ok?: boolean }
  return Boolean(o?.ok)
}

/** D247：区分「引擎没连上」与「引擎明确拒绝」。
 *  调用方据此决定能否安全降级：
 *  - 网络层失败（fetch reject / 超时 / HTTP 0）→ 可以走 File System Access 纯数据写回；
 *  - 引擎返回了 4xx/5xx + error 文案 → **不得**静默覆盖教师文件，必须把原因摊开。 */
export interface EngineCallError extends Error {
  /** true = 请求根本没到达引擎（离线/断网/超时） */
  network?: boolean
  /** 引擎返回的 HTTP 状态码（网络层失败时为 0） */
  status?: number
}

export function isEngineNetworkError(e: unknown): boolean {
  return Boolean((e as EngineCallError | null)?.network)
}

export interface KbWriteResult {
  path: string
  /** 引擎实际写入的章数 / 题数（旧引擎不返回时为 -1） */
  chapters: number
  rows: number
}

/** D247：把 PWA 的 `[{name, rows}]` 规范成 CLI/serve 契约 `{sheet: [条目]}`。
 *  引擎两侧（新/旧）都认 dict 形状：新引擎 `normalize_chapters` 两种都收，
 *  旧引擎只认 dict —— 前端先转一道，现场未更新的引擎也能样式写回成功。 */
export function canonicalChaptersForWrite(chapters: unknown): unknown {
  if (!Array.isArray(chapters)) return chapters
  const out: Record<string, unknown> = {}
  for (const ch of chapters) {
    if (!ch || typeof ch !== 'object') continue
    const c = ch as Record<string, unknown>
    const name = String(c.name ?? c.chap ?? c.sheet ?? c.title ?? '').trim()
    if (!name) continue
    out[name] = c.rows ?? c.items ?? []
  }
  return out
}

/** B4：把 PWA 内存 KbBook 交引擎 openpyxl 原位写回（保留样式）。
 *  `chapters` 允许两种形状：PWA 的 `[{name, rows}]` 或 CLI 契约 `{sheet:[条目]}`；
 *  发送前统一成 dict（兼容旧引擎），新引擎侧 `normalize_chapters` 再兜一层。 */
export async function writeKbViaEngine(
  engineAddr: string, token: string | undefined, kind: string, chapters: unknown,
): Promise<KbWriteResult> {
  const base = normalizeEngineAddr(engineAddr)
  let res: Response
  try {
    res = await fetch(engineUrlWithToken(base, '/kb/write', token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, chapters: canonicalChaptersForWrite(chapters) }),
    })
  } catch (e) {
    const err: EngineCallError = new Error(`引擎无响应：${String((e as Error)?.message || e)}`)
    err.network = true
    err.status = 0
    throw err
  }
  let o: { ok?: boolean; path?: string; error?: string; chapters?: number; rows?: number } = {}
  try {
    o = (await res.json()) as typeof o
  } catch { /* 非 JSON（如被反代/重定向成 HTML）：按状态码给文案 */ }
  if (!res.ok) {
    const detail = o?.error ? `HTTP ${res.status}：${o.error}` : `HTTP ${res.status}`
    const err: EngineCallError = new Error(detail)
    err.network = false
    err.status = res.status
    throw err
  }
  if (!o?.ok) {
    const err: EngineCallError = new Error(o?.error || o?.path || '引擎未确认写入')
    err.network = false
    err.status = res.status
    throw err
  }
  return {
    path: String(o.path ?? ''),
    chapters: Number.isFinite(o.chapters) ? Number(o.chapters) : -1,
    rows: Number.isFinite(o.rows) ? Number(o.rows) : -1,
  }
}

/** 订阅安装进度（SSE），返回最后状态 rc（0=成功；负/非0=失败）。onLine 每次 stdout 行回调。 */
export function streamInstall(engineAddr: string, jobId: string, token: string | undefined,
                              onLine: (line: string) => void, onDone: (rc: number) => void): () => void {
  const es = new EventSource(engineUrlWithToken(engineAddr, `/jobs/${jobId}/stream`, token))
  es.addEventListener('message', (ev) => onLine((ev as MessageEvent).data))
  es.addEventListener('done', (ev) => {
    const rc = Number(String((ev as MessageEvent).data).replace(/[^0-9-]/g, '') || '0')
    onDone(rc); es.close()
  })
  es.onerror = () => { es.close(); onDone(-1) }   // D64 §22.1：SSE 中断也 resolve（-1），UI 不永悬"安装中"
  return () => es.close()
}

export interface DoctorResult {
  ok: boolean
  engine: { version: string; workspace: string }
  checks: DoctorCheck[]
}

export interface EngineStatus {
  name: string
  version: string
  /** D77：短 commit；旧引擎可能没有。 */
  commit?: string
  workspace: boolean
  /** D67：同一进程的实例身份；PWA 重启后必须看到它变化。 */
  pid?: number
  instance_id?: string
  started_at?: string
  supervised?: boolean
  port?: number
}

export interface StatusResult {
  online: boolean
  status?: EngineStatus
  error?: string
}

/** 状态 → 体检表格图标（✓ / ! / ✗）。兼容 store 的 ok/warn/fail 四态。 */
export type AnyCheckStatus = DoctorStatus | 'pending' | 'ok' | 'warn' | 'fail'

export function statusGlyph(s: AnyCheckStatus): string {
  if (s === 'green' || s === 'ok') return '✓'
  if (s === 'yellow' || s === 'warn') return '!'
  if (s === 'red' || s === 'fail') return '✗'
  return '·'
}

/** 状态 → store 的 pending/ok/warn/fail 四态（复用现有 status-* 配色）。 */
export function statusClass(s: DoctorStatus | 'pending'): 'pending' | 'ok' | 'warn' | 'fail' {
  return s === 'green' ? 'ok' : s === 'yellow' ? 'warn' : s === 'red' ? 'fail' : 'pending'
}

/** 归一化引擎地址：去尾部斜杠；空值回落默认地址。 */
export function normalizeEngineAddr(addr: string): string {
  const a = (addr || '').trim()
  if (!a) return DEFAULT_ENGINE_ADDR
  return a.replace(/\/+$/, '')
}

/** 带超时的 GET（默认 4s：本地引擎未起时 connect 会立刻失败，
 *  超时主要兜地址配错指向外网/防火墙丢包的情形）。 */
async function getJson(url: string, timeoutMs = 4000): Promise<unknown> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

/** 追加引擎访问令牌（`assist serve --lan` 防蹭网 token，策略见 docs/05-D21/D5）。 */
export function engineUrlWithToken(engineAddr: string, path: string, token?: string): string {
  const base = normalizeEngineAddr(engineAddr)
  const u = new URL(path, base + '/')
  const t = (token || '').trim()
  if (t) u.searchParams.set('token', t)
  return u.toString()
}

/** GET /status —— 在线检测（在线/离线 chip + 版本显示）。 */
export async function fetchEngineStatus(engineAddr: string, token?: string): Promise<StatusResult> {
  const base = normalizeEngineAddr(engineAddr)
  const url = engineUrlWithToken(base, '/status', token)
  try {
    const raw = await getJson(url)
    const o = raw as Record<string, unknown>
    return {
      online: o.name === 'assist-engine',
      status: {
        name: String(o.name ?? ''),
        version: String(o.version ?? ''),
        commit: o.commit === undefined || o.commit === null ? undefined : String(o.commit),
        workspace: Boolean(o.workspace),
        pid: typeof o.pid === 'number' ? o.pid : undefined,
        instance_id: o.instance_id === undefined || o.instance_id === null
          ? undefined : String(o.instance_id),
        started_at: o.started_at === undefined || o.started_at === null
          ? undefined : String(o.started_at),
        supervised: typeof o.supervised === 'boolean' ? o.supervised : undefined,
        port: typeof o.port === 'number' ? o.port : undefined,
      },
    }
  } catch (e) {
    return { online: false, error: (e as Error).message }
  }
}

/** GET /doctor —— 体检真接入。失败返回 { ok:false, checks:[], online:false }，
 *  调用方据 online=false 渲染"引擎未在线"降级态（不抛异常）。 */
export interface DoctorCallResult extends DoctorResult {
  online: boolean
  error?: string
}

export function emptyDoctor(): DoctorCallResult {
  return { ok: false, engine: { version: '', workspace: '' }, checks: [], online: false }
}

export async function fetchDoctor(engineAddr: string, token?: string): Promise<DoctorCallResult> {
  const base = normalizeEngineAddr(engineAddr)
  try {
    const raw = (await getJson(engineUrlWithToken(base, '/doctor', token))) as Record<string, unknown>
    const checks = Array.isArray(raw.checks) ? raw.checks : []
    const engine = (raw.engine ?? {}) as Record<string, unknown>
    return {
      ok: Boolean(raw.ok),
      online: true,
      engine: { version: String(engine.version ?? ''), workspace: String(engine.workspace ?? '') },
      checks: checks.map((c) => {
        const it = c as Record<string, unknown>
        const s = String(it.status ?? 'yellow')
        return {
          name: String(it.name ?? '检查项'),
          status: (s === 'green' || s === 'red' ? s : 'yellow') as DoctorStatus,
          detail: it.detail === undefined || it.detail === null ? undefined : String(it.detail),
          // D64 §22.1 修复：id/fix 透传——此前被映射函数丢弃，
          // 导致 store 按 id 定版失效 + 每行 🔧修复 按钮永不出现
          ...(it.id !== undefined && it.id !== null ? { id: String(it.id) } : {}),
          ...(it.fix && typeof it.fix === 'object' ? { fix: it.fix as DoctorCheck['fix'] } : {}),
        }
      }),
    }
  } catch (e) {
    return { ...emptyDoctor(), error: (e as Error).message }
  }
}

/** 引擎未在线时的引导命令（D13：体检页逐项 + 复制命令按钮）。 */
export const SERVE_HINT_CMD = 'uv run assist serve        # 引擎在线后本页自动识别（默认 http://127.0.0.1:8601）'

/* ========== D81：Workspace / kb 管理 ========== */
export interface WorkspaceInfo {
  ok?: boolean
  workspace: string
  defaultWorkspace: string
  isDefault: boolean
  kbPath: string
  kbExists: boolean
  xlsx: string[]
  xlsxCount: number
}
export async function fetchWorkspaceInfo(engineAddr: string, token?: string): Promise<WorkspaceInfo> {
  const base = normalizeEngineAddr(engineAddr)
  return (await getJson2(engineUrlWithToken(base, '/workspace/info', token))) as WorkspaceInfo
}
export async function createDefaultKb(engineAddr: string, token?: string): Promise<WorkspaceInfo> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/workspace/bootstrap', token), { method: 'POST' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return (await res.json()) as WorkspaceInfo
}
export async function migrateKb(engineAddr: string, token: string | undefined, srcDir: string): Promise<{ ok?: boolean; copiedCount?: number; errors?: string[]; target?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/kb/migrate', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ srcDir }),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return (await res.json()) as { ok?: boolean; copiedCount?: number; errors?: string[]; target?: string }
}

/* ========== D65-P4：引擎版本检测（engine /engine/version） ========== */

export interface EngineVersionMeta {
  engine_version?: string
  commit?: string
  _path?: string
  _fallback?: boolean
}

export interface EngineUpdateInfo {
  online: boolean
  ok: boolean
  update_available: boolean | null
  local: EngineVersionMeta
  remote?: EngineVersionMeta | null
  remote_url?: string
  error?: string
}

/** GET /engine/version —— PWA「检测更新」；引擎未在线时 online=false。 */
export async function fetchEngineUpdate(engineAddr: string, token?: string): Promise<EngineUpdateInfo> {
  const base = normalizeEngineAddr(engineAddr)
  try {
    const raw = (await getJson(engineUrlWithToken(base, '/engine/version', token), 15000)) as Record<string, unknown>
    const local = (raw.local && typeof raw.local === 'object' ? raw.local : {}) as Record<string, unknown>
    const remote = raw.remote && typeof raw.remote === 'object' ? raw.remote as Record<string, unknown> : null
    const toMeta = (o: Record<string, unknown>): EngineVersionMeta => ({
      engine_version: o.engine_version === undefined || o.engine_version === null ? undefined : String(o.engine_version),
      commit: o.commit === undefined || o.commit === null ? undefined : String(o.commit),
      _path: o._path === undefined || o._path === null ? undefined : String(o._path),
      _fallback: o._fallback === undefined || o._fallback === null ? undefined : Boolean(o._fallback),
    })
    return {
      online: true,
      ok: Boolean(raw.ok),
      update_available: raw.update_available === null || raw.update_available === undefined
        ? null : Boolean(raw.update_available),
      local: toMeta(local),
      remote: remote ? toMeta(remote) : null,
      remote_url: raw.remote_url === undefined || raw.remote_url === null ? undefined : String(raw.remote_url),
      error: raw.error === undefined || raw.error === null ? undefined : String(raw.error),
    }
  } catch (e) {
    return { online: false, ok: false, update_available: null, local: {}, error: (e as Error).message }
  }
}

/* ========== D65-P2：浏览器内核直下清单（engine /pw/pkgs） ========== */

export interface PwPkgItem {
  name: string
  dir: string
  file: string
  needed: boolean
  installed: boolean
  in_inbox: boolean
  urls: Record<string, string>
}

export interface PwPkgsResult {
  ok: boolean
  online: boolean
  inbox?: string
  items: PwPkgItem[]
  reason?: string
  error?: string
}

/** GET /pw/pkgs —— PWA 展示直下链接、收包路径、目标目录与包状态。
 *  引擎未在线时返回 online=false，调用方保留静态降级 UI。 */
export async function fetchPwPkgs(engineAddr: string, token?: string): Promise<PwPkgsResult> {
  const base = normalizeEngineAddr(engineAddr)
  try {
    const raw = (await getJson(engineUrlWithToken(base, '/pw/pkgs', token), 15000)) as Record<string, unknown>
    const items = Array.isArray(raw.items) ? raw.items : []
    return {
      ok: Boolean(raw.ok),
      online: true,
      inbox: raw.inbox === undefined || raw.inbox === null ? undefined : String(raw.inbox),
      reason: raw.reason === undefined || raw.reason === null ? undefined : String(raw.reason),
      items: items.map((it) => {
        const o = it as Record<string, unknown>
        const urls = (o.urls && typeof o.urls === 'object' ? o.urls : {}) as Record<string, unknown>
        return {
          name: String(o.name ?? ''),
          dir: String(o.dir ?? ''),
          file: String(o.file ?? ''),
          needed: Boolean(o.needed),
          installed: Boolean(o.installed),
          in_inbox: Boolean(o.in_inbox),
          urls: Object.fromEntries(Object.entries(urls).map(([k, v]) => [k, String(v)])),
        }
      }),
    }
  } catch (e) {
    return { ok: false, online: false, items: [], error: (e as Error).message }
  }
}

/* ========== D63 T7/T8：学习通对接端点（engine serve xxt 组） ========== */

export interface XxtSessionStatus {
  verdict: 'alive' | 'dead' | 'unknown' | string
  checked_at?: string
  final_url?: string
  reasons?: string[]
  hint?: string
  storage_exists?: boolean
  storage_refreshed?: string
  /** D188：最近一次发现/提取是否被跳转到学习通登录页（只读布尔）。 */
  loginRedirect?: boolean
  /** D188：上述跳转记录的时间戳（epoch 秒）；仅用于前端判断是否早于本次重新登录。 */
  loginRedirectTs?: number
  /** D191：最近一次扫码登录成功完成的时间（epoch 秒，0=无）；隐藏更早的“被跳登录页”提示。 */
  loginCompletedTs?: number
  /** D191：当前仍在运行的扫码登录任务（空对象=没有）；刷新页面后可据此接上二维码。 */
  loginJob?: { job_id?: string; started_at?: number; age?: number }
}

export interface XxtRunRow {
  run_id: string
  ts_start?: string
  ts_end?: string
  failures?: number
  classes?: number
  works?: number
}

/** GET /xxt/status：体检（engine 侧 TTL 缓存）+ 头像 data-URL（alive 时非空）。 */
export async function fetchXxtStatus(engineAddr: string, token?: string)
  : Promise<{ verdict: string; avatar_dataurl?: string | null; info?: XxtSessionStatus
              login_redirect?: boolean; login_redirect_ts?: number
              login_completed_ts?: number }> {
  const base = normalizeEngineAddr(engineAddr)
  const o = (await getJson2(engineUrlWithToken(base, '/xxt/status', token))) as
    { ok: boolean; xxt?: XxtSessionStatus; avatar?: { ok?: boolean; dataurl?: string } }
  const x = (o.xxt || {}) as XxtSessionStatus
  return {
    verdict: x.verdict || 'unknown',
    avatar_dataurl: (o.avatar && o.avatar.ok && o.avatar.dataurl) ? o.avatar.dataurl : null,
    info: x,
    login_redirect: x.loginRedirect === true,
    login_redirect_ts: Number(x.loginRedirectTs || 0) || 0,
    login_completed_ts: Number(x.loginCompletedTs || 0) || 0,
  }
}

/** D191：`/xxt/login/start` 的不同返回。
 *
 * `busy` = 已有扫码任务在跑（409）：**不是失败**，页面应接管该任务继续显示二维码，
 * 而不是把教师卡在“已有任务在进行中”。
 */
export type XxtLoginStart =
  | { kind: 'started'; jobId: string; replacedJob: string }
  | { kind: 'busy'; jobId: string; startedAt: number; ageSec: number; error: string; hint: string }

/** POST /xxt/login/start：后台扫码登录任务（job_id 起步，QR 由 /xxt/qr 轮询）。
 *
 * `replace=true`（D192）：教师明确要重新出码 → 引擎先取消正在运行的旧扫码任务再开新的。
 * 不传时若已有任务在跑返回 409 busy，调用方可选择接管。
 */
export async function startXxtLogin(
  engineAddr: string, token?: string, opts?: { replace?: boolean },
): Promise<XxtLoginStart> {
  const base = normalizeEngineAddr(engineAddr)
  const path = opts?.replace
    ? '/xxt/login/start?replace=1'
    : '/xxt/login/start'
  const res = await fetch(engineUrlWithToken(base, path, token), { method: 'POST' })
  const o = (await res.json().catch(() => ({}))) as {
    job_id?: string; ok?: boolean; error?: string; hint?: string; stage?: string
    startedAt?: number; ageSec?: number; replacedJob?: string }
  if (res.status === 409 && o.stage === 'busy') {
    return {
      kind: 'busy',
      jobId: String(o.job_id || ''),
      startedAt: Number(o.startedAt || 0) || 0,
      ageSec: Number(o.ageSec || 0) || 0,
      error: String(o.error || '已有扫码登录任务在进行中'),
      hint: String(o.hint || ''),
    }
  }
  if (!res.ok) {
    // D189：把引擎的可读原因透传，不要只剩 “HTTP 409”。
    throw new Error(o.error || o.hint || `HTTP ${res.status}`)
  }
  return { kind: 'started', jobId: String(o.job_id || ''),
           replacedJob: String(o.replacedJob || '') }
}

/** POST /jobs/<id>/cancel：终止正在运行的 job（D192，用于取消卡住的扫码任务）。 */
export async function cancelXxtJob(
  engineAddr: string, token?: string, jobId?: string,
): Promise<{ ok: boolean; cancelled?: boolean; error?: string }> {
  if (!jobId) return { ok: false, error: 'job_id required' }
  const base = normalizeEngineAddr(engineAddr)
  try {
    const res = await fetch(
      engineUrlWithToken(base, `/jobs/${encodeURIComponent(jobId)}/cancel`, token),
      { method: 'POST' })
    const o = (await res.json().catch(() => ({}))) as {
      ok?: boolean; cancelled?: boolean; error?: string }
    return { ok: !!o.ok, cancelled: !!o.cancelled, error: o.error }
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message || e) }
  }
}

/** D189：GET /xxt/login/state —— 只读登录阶段（不含 cookie 值/token）。 */
export interface XxtLoginState {
  ok?: boolean
  stage?: string
  error?: string
  urlHost?: string
  cookies?: string[]
  updatedAt?: number
  qrExists?: boolean
  /** D192：引擎此刻是否有扫码登录任务在跑。 */
  jobRunning?: boolean
  /** D192：在跑任务的只读摘要（stale=已超过扫码等待上限、不可能再出新码）。 */
  job?: { job_id?: string; started_at?: number; age?: number; stale?: boolean }
}
/** GET /xxt/login/state —— 只读登录阶段（不含 cookie 值/token）。
 *
 * D190：传 `jobId` 时引擎只认该任务开始后写入的状态，避免把上一轮 `logged_in`
 * 当成这一轮的成功。
 * D191：不带 jobId 时（没有任务在跑），引擎会过滤上一轮遗留的 `logged_in`/旧二维码。
 */
export async function fetchXxtLoginState(
  engineAddr: string, token?: string, jobId?: string,
): Promise<XxtLoginState> {
  const base = normalizeEngineAddr(engineAddr)
  const path = jobId
    ? `/xxt/login/state?job_id=${encodeURIComponent(jobId)}`
    : '/xxt/login/state'
  try {
    return (await getJson2(engineUrlWithToken(base, path, token))) as XxtLoginState
  } catch {
    return { ok: false }
  }
}

/** 从 CLI job 输出里提取可读错误信息（D83 修复）。
 *
 * 背景：引擎 CLI 失败时先 echo 一份 indent JSON（`{ "ok": false, "error": "步骤…" }`），
 * 最后一行是 `}`；旧实现取末行 → PWA 只显示「}」。
 * 这里优先解析 JSON 的 error 字段（含后端步骤名）；没有则回退到最后一个非空行
 * （未捕获异常时即 traceback 末行的异常消息）。
 */
export function extractJobError(output: string): string {
  const raw = String(output || '')
  // 取**最后**一个 "error" 字段：CLI 末尾的结果 JSON 才是本 job 的结论
  let m: RegExpMatchArray | null = null
  for (const cand of raw.matchAll(/"error"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) m = cand
  if (m) {
    try { return JSON.parse(`"${m[1]}"`) as string } catch { return m[1] }
  }
  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean)
  return lines.length ? lines[lines.length - 1].slice(-400) : '未知错误（无输出）'
}

/** GET /jobs/<id>：D66 扫码登录任务状态（生成失败时给前端明确原因，而不是破图）。 */
export interface XxtLoginJobStatus {
  status: string
  returncode?: number | null
  /** D191：任务开始 epoch（/jobs 透传；仅诊断用，过滤仍以 job_id 为准）。 */
  started_at?: number
  lines?: string[]
}

export async function fetchXxtLoginJob(
  engineAddr: string, token: string | undefined, jobId: string,
): Promise<XxtLoginJobStatus> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, `/jobs/${encodeURIComponent(jobId)}`, token))
  if (res.status === 404) {
    // D191：引擎重启/任务过期后 job 不再存在——调用方据此停止轮询，而不是无限“生成中”。
    return { status: 'missing', returncode: null, started_at: 0, lines: [] }
  }
  const o = (await res.json().catch(() => ({}))) as {
      status?: string; returncode?: number | null; lines?: string[]; started_at?: number
    }
  return {
    status: String(o.status ?? 'unknown'),
    returncode: o.returncode ?? null,
    started_at: Number(o.started_at || 0) || 0,
    lines: Array.isArray(o.lines) ? o.lines.map(String) : [],
  }
}

/** POST /xxt/extract：D72 PWA 一键提取账户数据（当前仅 mode=all）。 */
export async function startXxtExtract(
  engineAddr: string, token?: string, opts?: { skip_notices?: boolean },
): Promise<string> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/extract', token), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'all', skip_notices: opts?.skip_notices ?? false }),
  })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const o = (await res.json()) as { error?: string; hint?: string }
      if (o?.error) detail = o.error
      if (o?.hint) detail += `（${o.hint}）`
    } catch { /* keep status */ }
    throw new Error(detail)
  }
  const o = (await res.json()) as { job_id?: string }
  if (!o?.job_id) throw new Error('引擎未返回 job_id')
  return o.job_id
}

export interface XxtTargetClass { name: string; classId: string; works?: string[] }
export interface XxtTargetCourse { name: string; courseId: string; classes: XxtTargetClass[] }
export interface XxtTargetDiffItem {
  kind?: 'course' | 'class'
  courseId?: string
  courseName?: string
  classId?: string
  name?: string
  old?: string
  new?: string
}
export interface XxtTargetsDiff {
  against_at?: string
  courses_added?: XxtTargetDiffItem[]
  courses_removed?: XxtTargetDiffItem[]
  classes_added?: XxtTargetDiffItem[]
  classes_removed?: XxtTargetDiffItem[]
  renamed?: XxtTargetDiffItem[]
  counts?: Record<string, number>
}
export interface XxtTargets {
  ok?: boolean
  discovered_at?: string
  courses?: XxtTargetCourse[]
  diff?: XxtTargetsDiff | null
  age_seconds?: number | null
  history_count?: number
  keep?: number
}

/** POST /xxt/discover：D72 targets 模式——只读发现「我教的课」课程/班级清单。 */
export async function startXxtDiscover(engineAddr: string, token?: string): Promise<string> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/discover', token), { method: 'POST' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const o = (await res.json()) as { job_id?: string }
  if (!o?.job_id) throw new Error('引擎未返回 job_id')
  return o.job_id
}

export interface XxtWork {
  name: string
  workId: string
  pending?: number | null
  submitted?: number | null
  unsubmitted?: number | null
  answer_window?: string
}
export interface XxtWorksClass {
  name: string
  classId: string
  cpi?: string
  works: XxtWork[]
  empty_confirmed?: boolean
  error?: string
}
export interface XxtWorksCourse { name: string; courseId: string; cpi?: string; classes: XxtWorksClass[] }
export interface XxtWorks { ok?: boolean; discovered_at?: string; courses?: XxtWorksCourse[] }

/** POST /xxt/works：D74-4 对选中班级惰性发现作业清单（只读，不进 mark）。 */
export async function startXxtDiscoverWorks(
  engineAddr: string, token: string | undefined, targets: XxtTargetCourse[],
): Promise<string> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/works', token), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ targets }),
  })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const o = (await res.json()) as { error?: string }
      if (o?.error) detail = o.error
    } catch { /* keep status */ }
    throw new Error(detail)
  }
  const o = (await res.json()) as { job_id?: string }
  if (!o?.job_id) throw new Error('引擎未返回 job_id')
  return o.job_id
}

/** GET /xxt/works：最近一次作业清单发现结果（无结果返回空）。 */
export async function fetchXxtWorks(engineAddr: string, token?: string): Promise<XxtWorks> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/works', token))
  if (res.status === 404) return { courses: [] }
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return (await res.json()) as XxtWorks
}

/** GET /xxt/targets：最近一次只读发现结果（无结果时返回空清单而非抛错）。 */
export async function fetchXxtTargets(engineAddr: string, token?: string): Promise<XxtTargets> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/targets', token))
  if (res.status === 404) return { courses: [] }
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return (await res.json()) as XxtTargets
}

export interface XxtFreshness {
  ok?: boolean
  age_seconds?: number | null
  level?: 'ok' | 'warn' | 'danger' | 'unknown' | string
  stale?: boolean
  hint?: string
}

/** GET /xxt/freshness：D74-8 发现快照新鲜度，供操作前预判。 */
export async function fetchXxtFreshness(
  engineAddr: string, token?: string,
): Promise<XxtFreshness> {
  const base = normalizeEngineAddr(engineAddr)
  return (await getJson2(engineUrlWithToken(base, '/xxt/freshness', token))) as XxtFreshness
}

/** POST /xxt/targets/history/clear：D74-3 清理发现结果历史快照（保留当前快照）。 */
export async function clearXxtTargetsHistory(
  engineAddr: string, token?: string,
): Promise<number> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/targets/history/clear', token),
    { method: 'POST' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const o = (await res.json()) as { removed?: string[] }
  return Array.isArray(o.removed) ? o.removed.length : 0
}

/** POST /xxt/extract（mode=targets）：只提取勾选的课程/班级。 */
export async function startXxtExtractTargets(
  engineAddr: string, token: string | undefined,
  targets: XxtTargetCourse[], opts?: { skip_notices?: boolean; appendRunId?: string },
): Promise<string> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/extract', token), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'targets', targets, skip_notices: opts?.skip_notices ?? false, append_run_id: opts?.appendRunId || '' }),
  })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const o = (await res.json()) as { error?: string; hint?: string }
      if (o?.error) detail = o.error
      if (o?.hint) detail += `（${o.hint}）`
    } catch { /* keep status */ }
    throw new Error(detail)
  }
  const o = (await res.json()) as { job_id?: string }
  if (!o?.job_id) throw new Error('引擎未返回 job_id')
  return o.job_id
}

/** POST /xxt/run/import：D73-9 导入旧 run JSON（文件内容直接上传，仅本机引擎落盘）。 */
export async function importXxtRun(
  engineAddr: string, token: string | undefined, data: unknown, filename?: string,
): Promise<{ run_id?: string; classes?: number; works?: number; courses?: number }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/run/import', token), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ data, filename }),
  })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const o = (await res.json()) as { error?: string }
      if (o?.error) detail = o.error
    } catch { /* keep status */ }
    throw new Error(detail)
  }
  const o = (await res.json()) as { imported?: { run_id?: string; classes?: number; works?: number; courses?: number } }
  return o.imported || {}
}

/** POST /xxt/run/<id>/delete：D73 删除单条 run JSON + run 级截图。 */
export async function deleteXxtRun(
  engineAddr: string, token: string | undefined, runId: string,
): Promise<number> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(
    base, `/xxt/run/${encodeURIComponent(runId)}/delete`, token), { method: 'POST' })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const o = (await res.json()) as { error?: string }
      if (o?.error) detail = o.error
    } catch { /* keep status */ }
    throw new Error(detail)
  }
  const o = (await res.json()) as { removed?: string[] }
  return Array.isArray(o.removed) ? o.removed.length : 0
}

/** POST /xxt/runs/clear：D73-11 清空全部 run（JSON + run 级截图 + run 级 HTML 存档）。 */
export async function clearXxtRuns(engineAddr: string, token?: string): Promise<number> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/runs/clear', token), { method: 'POST' })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const o = (await res.json()) as { error?: string }
      if (o?.error) detail = o.error
    } catch { /* keep status */ }
    throw new Error(detail)
  }
  const o = (await res.json()) as { removed?: string[] }
  return Array.isArray(o.removed) ? o.removed.length : 0
}

/** GET /xxt/runs：只读提取 run 清单（engine 本仓/工件目录）。 */
export async function fetchXxtRuns(engineAddr: string, token?: string): Promise<XxtRunRow[]>
  {
  const base = normalizeEngineAddr(engineAddr)
  const o = (await getJson2(engineUrlWithToken(base, '/xxt/runs', token))) as
    { ok: boolean; runs?: XxtRunRow[] }
  return o.runs || []
}

/** GET /xxt/run/<id>：单 run 全量 JSON（同源教师端，含姓名=本机隐私域）。 */
export async function fetchXxtRun(engineAddr: string, token: string | undefined, runId: string)
  : Promise<unknown> {
  const base = normalizeEngineAddr(engineAddr)
  return (await getJson2(engineUrlWithToken(base, `/xxt/run/${encodeURIComponent(runId)}`, token)))
}

async function getJson2(url: string, init?: RequestInit): Promise<unknown> {
  const res = await fetch(url, init)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

/* ========== D74-9：全局操作记录（journal） ========== */

export interface JournalEvent {
  ts?: string
  kind?: string
  source?: string
  result?: string
  run_id?: string | null
  duration_ms?: number | null
  params?: Record<string, unknown>
  error?: string
}

export interface JournalStats { files?: number; bytes?: number; months?: number }

export async function fetchJournal(
  engineAddr: string, token: string | undefined,
  opts?: { start?: string; end?: string; kind?: string; limit?: number },
): Promise<{ events: JournalEvent[]; stats: JournalStats }> {
  const base = normalizeEngineAddr(engineAddr)
  const qs = new URLSearchParams()
  if (opts?.start) qs.set('start', opts.start)
  if (opts?.end) qs.set('end', opts.end)
  if (opts?.kind) qs.set('kind', opts.kind)
  if (opts?.limit) qs.set('limit', String(opts.limit))
  const path = `/journal${qs.toString() ? `?${qs.toString()}` : ''}`
  const o = (await getJson2(engineUrlWithToken(base, path, token))) as
    { ok?: boolean; events?: JournalEvent[]; stats?: JournalStats }
  return { events: o.events || [], stats: o.stats || {} }
}

export async function clearJournal(engineAddr: string, token?: string): Promise<number> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/journal/clear', token), { method: 'POST' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const o = (await res.json()) as { removed?: string[] }
  return Array.isArray(o.removed) ? o.removed.length : 0
}

/* ========== D74-9/T：run 工件容量控制 ========== */

export interface XxtStorageStats {
  count?: number
  bytes?: number
  max_bytes?: number
  max_count?: number
}

export async function fetchXxtStorage(engineAddr: string, token?: string): Promise<XxtStorageStats> {
  const base = normalizeEngineAddr(engineAddr)
  const o = (await getJson2(engineUrlWithToken(base, '/xxt/storage', token))) as XxtStorageStats
  return o || {}
}

export async function pruneXxtRuns(
  engineAddr: string, token?: string,
): Promise<{ removed_count?: number; stats?: XxtStorageStats }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/runs/prune', token), { method: 'POST' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return (await res.json()) as { removed_count?: number; stats?: XxtStorageStats }
}

/* ========== D75-1：真实批阅列表预览 ========== */

export interface XxtReviewStudent {
  studentId?: string
  name: string
  score?: string
  status?: string
  graded?: boolean
  review_path?: string
  /** D126：作答原件文件名（相对 <XXT_HOME>/pages/review/<classId>/<workId>/） */
  images?: string[]
  workAnswerId?: string
  /** D130-T12：引擎解析出的**统一草稿键**（表与弹窗必须同源，直接用这个） */
  key?: string
}

export interface XxtReviewStudents {
  ok?: boolean
  count?: number
  scored?: number
  students?: XxtReviewStudent[]
  source?: string
  error?: string
  hint?: string
  /** D130-FIX2：引擎从磁盘反查到的批阅目录（刷新后 packId 为空时可直接用） */
  draftScopes?: string[]
}

// ---------------- D85 §3：本地人工批阅草稿 + 上传 ----------------

export interface XxtGradeDraft {
  score?: number
  comment?: string
  comment_text?: string
  images?: { name: string; data_b64: string }[]
  updatedAt?: string
}

export interface XxtGradeDrafts {
  ok?: boolean
  count?: number
  drafts?: Record<string, XxtGradeDraft>
  error?: string
  /** D130-FIX2：引擎实际使用的批阅目录（前端未传 taskId 时由磁盘反查得到） */
  resolvedTaskId?: string
  draftScopes?: string[]
}

/** GET /xxt/grade/drafts/<classId>/<workId>：读本地人工批阅草稿。 */
export async function fetchXxtGradeDrafts(
  engineAddr: string, token: string | undefined, classId: string, workId: string,
  /** D119：带上作业纸 id（草稿按 taskId 归属，不同作业批次不互相覆盖） */
  /** D127：`altTaskId` = 兼容读取的旧目录键（如单张作业纸 id），避免历史草稿读不到 */
  scope: { taskId?: string; classDir?: string; altTaskId?: string } = {},
): Promise<XxtGradeDrafts> {
  const base = normalizeEngineAddr(engineAddr)
  const qs = new URLSearchParams()
  if (scope.taskId) qs.set('taskId', scope.taskId)
  if (scope.classDir) qs.set('classDir', scope.classDir)
  if (scope.altTaskId) qs.set('altTaskId', scope.altTaskId)
  const path = `/xxt/grade/drafts/${encodeURIComponent(classId)}/${encodeURIComponent(workId)}`
    + (qs.toString() ? `?${qs}` : '')
  return (await getJson2(engineUrlWithToken(base, path, token))) as XxtGradeDrafts
}

// ---------------- D172：tag 审计（纯 Python，不调模型） ----------------

export interface AuditPairPaper {
  padId: string; tag: string; paperNo: string; paperStem: string; score: number
  detail?: { literal: number; number: number; numbersStudent: string[]
    numbersPaper: string[]; numbersShared: string[] }
}
export interface AuditPair {
  block: number; no: string; studentStem: string
  best?: { padId?: string; tag?: string; paperNo?: string; score?: number }
  perPaper?: AuditPairPaper[]
}
export interface AuditStudentRow {
  name: string
  rosterTag: string | null
  currentRosterTag?: string | null
  rosterTagSource?: string
  /** D239：回落到当前 roster 的原因（空串 = 本行确实用了包快照） */
  rosterFallbackReason?: string
  linkMissing?: number[]
  auditTag: string | null
  auditPadId?: string | null
  confidence: 'high' | 'medium' | 'low' | 'unknown'
  score: number
  margin: number
  verdict: 'match' | 'mismatch' | 'unknown'
  pairs?: AuditPair[]
  alternatives?: Array<{ padId: string; tag: string; score: number }>
  reason?: string
  resolution?: { at: string; action: string; from: string; to: string; by: string } | null
  /** D173：tag 是否不同（**事实**，与 verdict 解耦） */
  tagDiffers?: boolean
  /** D173：旧格式转写（无 items[]）→ 建议重新转写 */
  legacyFormat?: boolean
  /** D173：判据（方法/权重/每张纸合计） */
  why?: { method?: string; bigramWeight?: number; numberWeight?: number
    minScore?: number; marginMin?: number; onlyPrintedQuestion?: boolean
    perPaperTotals?: Array<{ padId: string; tag: string; score: number
      rawScore?: number; coverage?: number; questionCount?: number }> }
  tagHistory?: Array<{ at: string; from: string; to: string; by?: string
    reason?: string; note?: string }>
}
export interface TagAuditReport {
  ok?: boolean
  missing?: boolean
  error?: string
  packId?: string
  engine?: string
  generatedAt?: string
  rosterTagSource?: string
  /** D239：审计依据快照的新鲜度/覆盖诊断 */
  snapshotMissing?: boolean
  snapshot?: { present?: boolean; missing?: boolean; generatedAt?: string
    source?: string; count?: number; path?: string; error?: string
    lookup?: { classDir?: string; packId?: string } }
  snapshotDiff?: { ok?: boolean; changed?: boolean; stale?: boolean
    added?: Array<{ number?: string; name?: string }>
    removed?: Array<{ number?: string; name?: string }>
    tagChanged?: Array<{ number?: string; name?: string; from?: string; to?: string }>
    counts?: { added?: number; removed?: number; tagChanged?: number; total?: number }
    error?: string }
  snapshotFallbackToCurrentRoster?: string[]
  papers?: Array<{ padId: string; tag: string; questionCount: number }>
  students?: AuditStudentRow[]
  skippedNotTranscribed?: Array<{ name: string; reason: string }>
  summary?: { match: number; mismatch: number; unknown: number }
  byRosterTag?: Record<string, { ok: number; bad: number; unknown: number }>
  history?: Array<Record<string, unknown>>
  path?: string
}

/** GET /grade/audit-tags：读某包的审计结果（不存在 → `missing:true`）。 */
export async function fetchTagAudit(
  engineAddr: string, token: string | undefined,
  scope: { classDir: string; packId: string },
): Promise<TagAuditReport> {
  const base = normalizeEngineAddr(engineAddr)
  const qs = new URLSearchParams({ classDir: scope.classDir, packId: scope.packId })
  return (await getJson2(engineUrlWithToken(base, `/grade/audit-tags?${qs}`, token))) as TagAuditReport
}

/** POST /grade/audit-tags/run：跑一次审计（**不调模型**）。 */
export async function runTagAudit(
  engineAddr: string, token: string | undefined,
  payload: { classDir: string; packId: string
    /** taskpad 原样（题干由**引擎**从题库解析；前端不拼题目） */
    taskpads?: any[]
    /** 已含题干的作业纸（CLI/测试用） */
    pads?: Array<{ padId: string; tag: string; questions: Array<{ no: string; content: string }> }>
    students?: string[]; cfg?: Record<string, number> },
): Promise<TagAuditReport> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/grade/audit-tags/run', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return (await res.json().catch(() => ({ ok: false, error: '引擎返回非 JSON' }))) as TagAuditReport
}

/** POST /grade/audit-tags/apply：教师确认后**补丁式**改 tag（自动存历史副本）。 */
export async function applyTagAudit(
  engineAddr: string, token: string | undefined,
  payload: { classDir: string; packId: string
    changes: Array<{ name: string; tag: string; number?: string; note?: string }>
    reason?: string },
): Promise<{ ok?: boolean; error?: string; applied?: Array<{ name: string; from: string; to: string }>
  unchanged?: string[]; missing?: string[]; historyPath?: string; written?: boolean }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/grade/audit-tags/apply', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return (await res.json().catch(() => ({ ok: false, error: '引擎返回非 JSON' })))
}

/** GET /grade/audit-tags?history=1：列出可撤销的快照历史副本。 */
export async function fetchTagAuditHistory(
  engineAddr: string, token: string | undefined,
  scope: { classDir: string; packId: string },
): Promise<{ ok?: boolean; history?: Array<{ file: string; at: string; reason: string
  snapshotSource?: string; count: number }>; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const qs = new URLSearchParams({ classDir: scope.classDir, packId: scope.packId, history: '1' })
  return (await getJson2(engineUrlWithToken(base, `/grade/audit-tags?${qs}`, token))) as
    { ok?: boolean; history?: Array<{ file: string; at: string; reason: string
      snapshotSource?: string; count: number }>; error?: string }
}

/** POST /grade/audit-tags/undo-student：按学生撤销最近一次 tag 变更（追加记录）。 */
export async function undoStudentTagApi(
  engineAddr: string, token: string | undefined,
  payload: { classDir: string; packId: string; name: string; note?: string },
): Promise<{ ok?: boolean; error?: string; written?: boolean; name?: string
  from?: string; to?: string; note?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/grade/audit-tags/undo-student', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return (await res.json().catch(() => ({ ok: false, error: '引擎返回非 JSON' })))
}

/** POST /grade/audit-tags/undo：撤销（从历史副本恢复快照）。 */
export async function undoTagAudit(
  engineAddr: string, token: string | undefined,
  payload: { classDir: string; packId: string; file?: string },
): Promise<{ ok?: boolean; error?: string; restoredFrom?: string; count?: number }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/grade/audit-tags/undo', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return (await res.json().catch(() => ({ ok: false, error: '引擎返回非 JSON' })))
}

/** POST /xxt/grade/draft：保存单个学生的人工批阅草稿（本地文件，非平台写操作）。 */
export async function saveXxtGradeDraft(
  engineAddr: string, token: string | undefined,
  payload: { classId: string; workId: string; key: string; score?: number | null
    /** D119：草稿按作业纸归属（不同作业批次不互相覆盖） */
    taskId?: string; classDir?: string
    comment?: string; commentText?: string; images?: { name: string; data_b64: string }[]
    student?: string; tag?: string
    ai?: Record<string, unknown>; human?: Record<string, unknown> | null
    human_mode?: string; revision?: Record<string, unknown> | null },
): Promise<{ ok?: boolean; key?: string; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/grade/draft', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as { ok?: boolean; key?: string; error?: string }
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** POST /xxt/grade/draft/preview：**不写盘**预览"这份批阅将发出的报告"（D175）。
 *
 *  传入与保存完全相同的字段（可带上尚未保存的编辑值），引擎与已存 AI 基线合并后
 *  返回 markdown + kind。用途：教师改完批语/分数，先看到最终成品再决定保存。 */
export async function previewXxtGradeDraft(
  engineAddr: string, token: string | undefined,
  payload: Record<string, unknown>,
): Promise<{ ok?: boolean; markdown?: string; kind?: string; revised?: boolean
  error?: string; effective?: Record<string, unknown> }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/grade/draft/preview', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return (await res.json().catch(() => ({ ok: false, error: '引擎返回非 JSON' }))) as
    { ok?: boolean; markdown?: string; kind?: string; revised?: boolean; error?: string }
}

/** POST /xxt/grade/delete-draft：删除单个学生草稿。 */
export async function deleteXxtGradeDraft(
  engineAddr: string, token: string | undefined,
  payload: { classId: string; workId: string; key: string },
): Promise<{ ok?: boolean; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/grade/delete-draft', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string }
}

/** POST /xxt/grade/upload：把本地草稿上传到平台（send=false 为 dry-run；返回 job_id）。 */
export async function startXxtGradeUpload(
  engineAddr: string, token: string | undefined,
  payload: { courseId: string; classId: string; cpi: string; workId: string
    student?: string; send?: boolean; force?: boolean
    /** D200：true=只上传报告图+分数（不重复上传原始批语文本）；false=连批语文本一起传。 */
    reportOnly?: boolean
    /** D201：必须带 scope，否则引擎只读旧布局草稿 → “本地无该作业的批阅草稿”。 */
    classDir?: string
    taskId?: string
    /** D208：只上传这些学生（按对照表确认后的名单）。 */
    students?: string[]
    /** D211：覆盖原报告——先清空平台旧批语/旧报告图，再写新图与新分数。 */
    overwrite?: boolean
    /** D217：允许上传“疑似错卷”的学生（默认跳过）。 */
    allowMismatch?: boolean },
): Promise<string> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/grade/upload', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try { const o = (await res.json()) as { error?: string }; if (o?.error) detail = o.error } catch { /* keep */ }
    throw new Error(detail)
  }
  const o = (await res.json()) as { job_id?: string }
  if (!o?.job_id) throw new Error('引擎未返回 job_id')
  return o.job_id
}

// ---------------- D86：AI 辅助批阅（provider 设置 / 班级映射 / AI 运行 / 报告） ----------------

export interface LlmProvider {
  name: string
  base_url: string
  models?: string[]
  batch_support?: boolean
  api_key?: string
  has_key?: boolean
  /** D136：自定义请求头（仅 x-* 与 user-agent）；如 opencode-go 的 x-opencode-session */
  headers?: Record<string, string>
  /** D136：自定义 user-agent */
  user_agent?: string
}
export interface LlmStageCfg { provider?: string; model?: string; batch?: boolean }
export interface LlmConfig {
  ok?: boolean
  providers?: LlmProvider[]
  stages?: Record<string, LlmStageCfg>
  default_base_url?: string
  error?: string
}

/** GET /llm/config：provider（**掩码**）+ 两段式配置。 */
export async function fetchLlmConfig(engineAddr: string, token?: string): Promise<LlmConfig> {
  const base = normalizeEngineAddr(engineAddr)
  return (await getJson2(engineUrlWithToken(base, '/llm/config', token))) as LlmConfig
}

/** POST /llm/provider：{action:'set'|'delete'|'stage', ...}。 */
export async function postLlmProvider(
  engineAddr: string, token: string | undefined,
  payload: { action?: 'set' | 'delete' | 'stage'
    name?: string; base_url?: string; api_key?: string | null; batch_support?: boolean
    model?: string; stage?: string; provider?: string; batch?: boolean; forget_model?: string
    /** D137：自定义请求头（仅 x-* 与 user-agent，引擎白名单强校验） */
    headers?: Record<string, string>
    /** D137：自定义 user-agent */
    user_agent?: string },
): Promise<LlmConfig & { ok?: boolean; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/llm/provider', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return (await res.json().catch(() => ({}))) as LlmConfig & { ok?: boolean; error?: string }
}

export interface XxtClassMap {
  ok?: boolean
  map?: Record<string, string>
  candidates?: { classDir: string; dirName: string; rosters: string[] }[]
  classDir?: string
  source?: string
  error?: string
}

/** GET /xxt/class-map：映射 + 本地候选目录。 */
export async function fetchXxtClassMap(engineAddr: string, token?: string): Promise<XxtClassMap> {
  const base = normalizeEngineAddr(engineAddr)
  return (await getJson2(engineUrlWithToken(base, '/xxt/class-map', token))) as XxtClassMap
}

/** POST /xxt/class-map：{courseId,classId,classDir} 或 {auto:true,name}。 */
export async function postXxtClassMap(
  engineAddr: string, token: string | undefined,
  payload: { courseId: string; classId: string; classDir?: string; auto?: boolean
    name?: string; write?: boolean },
): Promise<XxtClassMap> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/class-map', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return (await res.json().catch(() => ({}))) as XxtClassMap
}

/** D219：批阅启动结果——`busy` 表示已有任务在跑，页面应接上它而不是报错。 */
export type XxtGradeStart =
  | { kind: 'started'; jobId: string }
  | { kind: 'busy'; jobId: string; error: string
      /** D240：正在运行的任务范围——全班/逐生。旧引擎没有该字段时为 unknown。 */
      runningScope?: 'class' | 'student' | 'unknown'
      runningStudents?: string[] }

/** POST /xxt/grade/ai-run：把作业包 + 班级/作业交给引擎跑 AI 两段式（返回 job_id）。 */
export async function startXxtGradeAi(
  engineAddr: string, token: string | undefined,
  payload: { courseId: string; classId: string; cpi: string; workId: string
    /** D127：批阅作用域键（作业包 id；未用包时留空=按单张作业纸 id） */
    packId?: string
    taskpad: Record<string, unknown>; pads?: Record<string, unknown>[]
    mode?: string; tags?: string[]; limit?: number
    /** D106：图片发送模式（auto=分段压缩 | original=原图，便于对比转录效果） */
    imageMode?: 'auto' | 'original'
    /** D106：让 AI 用 SVG 重绘手绘图（默认关） */
    svgRedraw?: boolean
    /** D125：分步批阅 —— 本次只跑这些步骤（如 ['transcribe'] / ['transcribe','evaluate']） */
    steps?: string[]
    /** D125：转录有学生失败时仍继续（默认中止） */
    allowPartial?: boolean
    /** D148：只处理这些学生（逐生补批） */
    students?: string[]
    /** D157：强制重跑（已有转写/评阅也重新生成） */
    force?: boolean },
): Promise<XxtGradeStart> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/grade/ai-run', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as {
    job_id?: string; error?: string; hint?: string; stage?: string
    runningScope?: string; runningStudents?: string[] }
  // D219：409 busy = 该作业已有批阅任务在跑 → 接上它（不是失败）
  // D240：同时带回该任务的真实范围，前端不能把全班任务冒充成当前学生的任务。
  if (res.status === 409 && o.stage === 'busy' && o.job_id) {
    const runningScope = o.runningScope === 'class' || o.runningScope === 'student'
      ? o.runningScope : 'unknown'
    return { kind: 'busy', jobId: String(o.job_id),
             error: String(o.error || '该作业已有批阅任务在运行'),
             runningScope,
             runningStudents: Array.isArray(o.runningStudents)
               ? o.runningStudents.map(String) : [] }
  }
  if (!res.ok) {
    throw new Error(o.error || o.hint || `HTTP ${res.status}`)
  }
  if (!o?.job_id) throw new Error('引擎未返回 job_id')
  return { kind: 'started', jobId: String(o.job_id) }
}

/** POST /xxt/grade/render-drafts：按 task 产物的批阅结果重新生成本地草稿 + 报告 PNG。 */
export async function startXxtGradeRenderDrafts(
  engineAddr: string, token: string | undefined,
  payload: { courseId: string; classId: string; cpi?: string; workId: string
    taskId: string; kind: 'ai' | 'human' },
): Promise<string> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/grade/render-drafts', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try { const o = (await res.json()) as { error?: string }; if (o?.error) detail = o.error } catch { /* keep */ }
    throw new Error(detail)
  }
  const o = (await res.json()) as { job_id?: string }
  if (!o?.job_id) throw new Error('引擎未返回 job_id')
  return o.job_id
}

/** GET /xxt/preview/students/<classId>/<workId>[?run_id=]：
 *  解析本地 review 列表存档；无存档时引擎会回退到 students.json manifest。 */
export async function fetchXxtReviewStudents(
  engineAddr: string, token: string | undefined,
  classId: string, workId: string, runId?: string,
  /** D130-T12：把「定位草稿」的参数一并传过去，服务端据此给出统一的 `students[].key`
   *  （草稿可能按 workAnswerId 或姓名写；键必须由引擎权威解析，前端不得自行拼接）。 */
  scope?: { taskId?: string; altTaskId?: string; classDir?: string
    /** D239：优先用已下载 students.json（图片与逐生审核同源），别用旧 review HTML */
    preferManifest?: boolean },
): Promise<XxtReviewStudents> {
  const base = normalizeEngineAddr(engineAddr)
  const qs = new URLSearchParams()
  if (runId) qs.set('run_id', runId)
  if (scope?.taskId) qs.set('taskId', scope.taskId)
  if (scope?.altTaskId) qs.set('altTaskId', scope.altTaskId)
  if (scope?.classDir) qs.set('classDir', scope.classDir)
  if (scope?.preferManifest) qs.set('preferManifest', '1')
  const q = qs.toString()
  const path = `/xxt/preview/students/${encodeURIComponent(classId)}/${encodeURIComponent(workId)}`
    + (q ? `?${q}` : '')
  return (await getJson2(engineUrlWithToken(base, path, token))) as XxtReviewStudents
}

/* ========== D77：课程通知发布（写操作，engine CLI 套壳） ========== */

export interface XxtNoticeTargetClass { classId: string; name?: string }
export interface XxtNoticeTargetCourse { courseId: string; courseName?: string; classes: XxtNoticeTargetClass[] }
export interface XxtNoticeAttachment { name: string; path: string; rel: string; size: number; mtime: number; generated_at?: string }

/** GET /xxt/notice/attachments：列出 workspace 下 classes/sheets 目录中的 PDF。 */
export async function fetchXxtNoticeAttachments(
  engineAddr: string, token?: string, limit = 200,
): Promise<XxtNoticeAttachment[]> {
  const base = normalizeEngineAddr(engineAddr)
  const raw = await getJson2(engineUrlWithToken(base, `/xxt/notice/attachments?limit=${encodeURIComponent(String(limit))}`, token))
  const o = raw as Record<string, unknown>
  return Array.isArray(o.items) ? (o.items as XxtNoticeAttachment[]) : []
}

/** POST /xxt/notice/send：发起 dry-run 或真正发送 job。 */
export async function startXxtNoticeSend(
  engineAddr: string, token: string | undefined,
  payload: { targets: XxtNoticeTargetCourse[]; title: string; bodyHtml: string; attachments: string[]; send: boolean },
): Promise<{ jobId: string; mode: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/notice/send', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try { const o = (await res.json()) as { error?: string }; if (o?.error) detail = o.error } catch {}
    throw new Error(detail)
  }
  const o = (await res.json()) as { job_id?: string; mode?: string }
  if (!o?.job_id) throw new Error('引擎未返回 job_id')
  return { jobId: o.job_id, mode: String(o.mode || (payload.send ? 'send' : 'dry-run')) }
}

export async function fetchXxtAttachmentWhitelist(engineAddr: string, token?: string): Promise<string[]> {
  const base = normalizeEngineAddr(engineAddr)
  const o = (await getJson2(engineUrlWithToken(base, '/xxt/notice/attachment-whitelist', token))) as { items?: string[] }
  return o.items || []
}
export async function saveXxtAttachmentWhitelist(engineAddr: string, token: string | undefined, items: string[]): Promise<string[]> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/notice/attachment-whitelist', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items }),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const o = (await res.json()) as { items?: string[] }
  return o.items || []
}

export interface XxtAllowItem { courseId: string; classId: string; name?: string }
export interface XxtWorkFolder { directoryId: string; name: string }

export async function fetchXxtWriteAllowlist(engineAddr: string, token?: string): Promise<XxtAllowItem[]> {
  const base = normalizeEngineAddr(engineAddr)
  const o = (await getJson2(engineUrlWithToken(base, '/xxt/write-allowlist', token))) as { items?: XxtAllowItem[] }
  return o.items || []
}
export async function saveXxtWriteAllowlist(engineAddr: string, token: string | undefined, items: XxtAllowItem[]): Promise<XxtAllowItem[]> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/write-allowlist', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items }),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const o = (await res.json()) as { items?: XxtAllowItem[] }
  return o.items || []
}
export async function fetchXxtWorkFolders(engineAddr: string, token: string | undefined, courseId: string, classId: string, cpi: string): Promise<XxtWorkFolder[]> {
  const base = normalizeEngineAddr(engineAddr)
  const path = `/xxt/work/folders?courseId=${encodeURIComponent(courseId)}&classId=${encodeURIComponent(classId)}&cpi=${encodeURIComponent(cpi)}`
  const o = (await getJson2(engineUrlWithToken(base, path, token))) as { items?: XxtWorkFolder[] }
  return o.items || []
}
export async function fetchXxtWorkDetail(engineAddr: string, token: string | undefined, courseId: string, classId: string, cpi: string, workLibraryId: string): Promise<{ ok?: boolean; title?: string; stemHtml?: string; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const path = `/xxt/work/detail?courseId=${encodeURIComponent(courseId)}&classId=${encodeURIComponent(classId)}&cpi=${encodeURIComponent(cpi)}&workLibraryId=${encodeURIComponent(workLibraryId)}`
  return (await getJson2(engineUrlWithToken(base, path, token))) as { ok?: boolean; title?: string; stemHtml?: string; error?: string }
}
export async function createXxtWorkFolder(engineAddr: string, token: string | undefined, payload: { courseId: string; classId: string; cpi: string; directoryId: string; title: string }): Promise<{ ok?: boolean; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/work/folder-create', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try { const o = (await res.json()) as { error?: string }; if (o?.error) detail = o.error } catch {}
    throw new Error(detail)
  }
  return (await res.json()) as { ok?: boolean; error?: string }
}
export async function copyXxtWork(engineAddr: string, token: string | undefined, payload: { courseId: string; classId: string; cpi: string; directoryId: string; workLibraryId: string; title: string }): Promise<{ ok?: boolean; newWorkLibraryId?: string; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/work/copy', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try { const o = (await res.json()) as { error?: string }; if (o?.error) detail = o.error } catch {}
    throw new Error(detail)
  }
  return (await res.json()) as { ok?: boolean; newWorkLibraryId?: string; error?: string }
}

export async function startXxtWorkCreate(engineAddr: string, token: string | undefined, payload: { courseId: string; classId: string; cpi: string; title: string; stemHtml: string; directoryId?: string; attachments?: { name: string; data_b64: string }[] }): Promise<string> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/work/create', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try { const o = (await res.json()) as { error?: string }; if (o?.error) detail = o.error } catch {}
    throw new Error(detail)
  }
  const o = (await res.json()) as { job_id?: string }
  if (!o?.job_id) throw new Error('引擎未返回 job_id')
  return o.job_id
}

/* ========== D79：发布-学习通（通知上传 / 作业列表与发布） ========== */

export interface XxtWorkLibraryItem { workLibraryId: string; type?: string; text?: string; canEdit?: boolean; publishedClasses?: string[] }

export async function uploadXxtNoticeFiles(
  engineAddr: string, token: string | undefined,
  items: { name: string; data_b64: string }[],
): Promise<XxtNoticeAttachment[]> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/notice/upload', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items }),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const o = (await res.json()) as { items?: XxtNoticeAttachment[] }
  return o.items || []
}

/** GET /xxt/work/list：读取作业库条目（含未发布草稿）。 */
export async function fetchXxtWorkList(
  engineAddr: string, token: string | undefined,
  courseId: string, classId: string, cpi: string, directoryId = '0', classIds?: string[],
): Promise<{ ok?: boolean; items?: XxtWorkLibraryItem[]; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const cids = (classIds && classIds.length) ? `&classIds=${encodeURIComponent(classIds.join(','))}` : ''
  const path = `/xxt/work/list?courseId=${encodeURIComponent(courseId)}&classId=${encodeURIComponent(classId)}&cpi=${encodeURIComponent(cpi)}&directoryId=${encodeURIComponent(directoryId)}${cids}`
  return (await getJson2(engineUrlWithToken(base, path, token))) as { ok?: boolean; items?: XxtWorkLibraryItem[]; error?: string }
}

/** POST /xxt/work/publish：dry-run 或发布已有作业。 */
export async function startXxtWorkPublish(
  engineAddr: string, token: string | undefined,
  payload: { courseId: string; classId: string; classIds?: string[]; workLibraryId: string; cpi: string;
    startTime?: string; endTime?: string; allowLate?: boolean; lateDeadline?: string;
    redoTimes?: number; send: boolean },
): Promise<{ jobId: string; mode: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/work/publish', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try { const o = (await res.json()) as { error?: string }; if (o?.error) detail = o.error } catch {}
    throw new Error(detail)
  }
  const o = (await res.json()) as { job_id?: string; mode?: string }
  if (!o?.job_id) throw new Error('引擎未返回 job_id')
  return { jobId: o.job_id, mode: String(o.mode || (payload.send ? 'send' : 'dry-run')) }
}

/* ========== D75-1c/d：批阅图片 + 两栏批语 ========== */

export interface XxtReviewImageWork {
  classId: string
  workId: string
  courseId?: string
  courseName?: string
  className?: string
  workName?: string
  count?: number
  students?: number
  bytes?: number
  mtime?: number
  generated_at?: string
  images?: string[]
  comment_count?: number
  images_deleted?: boolean
  students_total?: number
  students_with_images?: number
  zero_image_count?: number
  zero_image_students?: string[]
}

export interface XxtReviewIndex {
  works?: XxtReviewImageWork[]
  stats?: { works?: number; images?: number; bytes?: number }
}

export async function startXxtReviewDownload(
  engineAddr: string, token: string | undefined,
  opts: { courseId: string; classId: string; workId: string
    courseName?: string; className?: string; workName?: string; limit?: number
    mode?: 'full' | 'missing' | 'update' | 'comments-only'
    allowPost?: string[] },
): Promise<string> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/review/download', token), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(opts),
  })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const o = (await res.json()) as { error?: string }
      if (o?.error) detail = o.error
    } catch { /* keep status */ }
    throw new Error(detail)
  }
  const o = (await res.json()) as { job_id?: string }
  if (!o?.job_id) throw new Error('引擎未返回 job_id')
  return o.job_id
}

export async function fetchXxtReviewIndex(
  engineAddr: string, token?: string,
): Promise<XxtReviewIndex> {
  const base = normalizeEngineAddr(engineAddr)
  return (await getJson2(engineUrlWithToken(base, '/xxt/review/index', token))) as XxtReviewIndex
}

export async function pruneXxtReview(engineAddr: string, token?: string): Promise<number> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/review/prune', token), { method: 'POST' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const o = (await res.json()) as { removed_count?: number }
  return o.removed_count || 0
}

export function xxtReviewFileUrl(
  engineAddr: string, token: string | undefined, classId: string, workId: string, fname: string,
): string {
  const base = normalizeEngineAddr(engineAddr)
  return engineUrlWithToken(
    base, `/xxt/review/file/${encodeURIComponent(classId)}/${encodeURIComponent(workId)}/${encodeURIComponent(fname)}`,
    token)
}

/* ========== D75-1e / D75-4：探针 PWA 化 + 逐生预览 ========== */

export interface XxtReviewProbeDetail {
  name?: string
  workAnswerId?: string
  images?: number
  comment_len?: number
  per_question_comments?: number
  score?: string
  error?: string
}

export interface XxtReviewProbe {
  ok?: boolean
  students?: { name: string; status?: string; workAnswerId: string }[]
  details?: XxtReviewProbeDetail[]
  aborted?: { method?: string; url?: string }[]
  error?: string
  hint?: string
}

export async function startXxtReviewProbe(
  engineAddr: string, token: string | undefined,
  opts: { courseId: string; classId: string; workId: string; sample?: number },
): Promise<string> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/review/probe', token), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(opts),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const o = (await res.json()) as { job_id?: string }
  if (!o?.job_id) throw new Error('引擎未返回 job_id')
  return o.job_id
}

export async function fetchXxtReviewProbeLatest(
  engineAddr: string, token?: string,
): Promise<XxtReviewProbe> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/review/probe/latest', token))
  if (res.status === 404) return { ok: false, error: 'no probe yet' }
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return (await res.json()) as XxtReviewProbe
}

export interface XxtReviewManifestStudent {
  studentId?: string
  name: string
  workAnswerId?: string
  status?: string
  images?: string[]
  comment?: string
  comment_text?: string
  comment_images?: string[]
  per_question_comments?: string[]
  per_question_comment_texts?: string[]
  per_question_comment_images?: string[][]
  ueditor0?: string
  score?: string
  error?: string
}

export interface XxtReviewManifest {
  ok?: boolean
  classId?: string
  workId?: string
  courseId?: string
  courseName?: string
  className?: string
  workName?: string
  generated_at?: string
  students?: XxtReviewManifestStudent[]
}

export async function fetchXxtReviewWork(
  engineAddr: string, token: string | undefined, classId: string, workId: string,
): Promise<XxtReviewManifest> {
  const base = normalizeEngineAddr(engineAddr)
  return (await getJson2(engineUrlWithToken(
    base, `/xxt/review/work/${encodeURIComponent(classId)}/${encodeURIComponent(workId)}`, token,
  ))) as XxtReviewManifest
}


/** POST /xxt/review/work/<class>/<work>/delete：删除该次作业图片，保留 students.json 清单。 */
export async function deleteXxtReviewWork(
  engineAddr: string, token: string | undefined, classId: string, workId: string,
): Promise<{ deleted_answer?: number; deleted_comment?: number }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(
    base, `/xxt/review/work/${encodeURIComponent(classId)}/${encodeURIComponent(workId)}/delete`, token),
    { method: 'POST' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return (await res.json()) as { deleted_answer?: number; deleted_comment?: number }
}

/** POST /xxt/review/work/<class>/<work>/purge：彻底删除该次作业目录（含 students.json）。 */
export async function purgeXxtReviewWork(
  engineAddr: string, token: string | undefined, classId: string, workId: string,
): Promise<{ purged?: boolean }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(
    base, `/xxt/review/work/${encodeURIComponent(classId)}/${encodeURIComponent(workId)}/purge`, token),
    { method: 'POST' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return (await res.json()) as { purged?: boolean }
}

/* ---------------- D87 §5：水印样式库（serve 端点） ---------------- */

export interface WmStyleItem { image: string; pos?: string; ratio?: number; alpha?: number }
export interface WmStyle {
  name: string; enabled?: boolean; pageText?: boolean; default?: boolean
  items?: WmStyleItem[]; updatedAt?: string
}

/** GET /watermark/styles：命名样式列表（含 default 标记）+ 素材文件清单。 */
export async function fetchWatermarkStyles(
  engineAddr: string, token?: string, assetsDir?: string,
): Promise<{ ok?: boolean; assets_dir?: string; source?: string; styles?: WmStyle[]; files?: string[] }> {
  const base = normalizeEngineAddr(engineAddr)
  const q = assetsDir ? `?assets_dir=${encodeURIComponent(assetsDir)}` : ''
  return (await getJson2(engineUrlWithToken(base, `/watermark/styles${q}`, token))) as
    { ok?: boolean; assets_dir?: string; source?: string; styles?: WmStyle[]; files?: string[] }
}

/** POST /watermark/style：样式 CRUD（action = save|rename|delete|set_default）。 */
export async function saveWatermarkStyle(
  engineAddr: string, token: string | undefined,
  payload: { action?: 'save' | 'rename' | 'delete' | 'set_default'; name: string
    new_name?: string; default?: boolean; style?: Partial<WmStyle>; assets_dir?: string },
): Promise<{ ok?: boolean; error?: string; assets_dir?: string; styles?: WmStyle[]; style?: WmStyle }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/watermark/style', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as
    { ok?: boolean; error?: string; assets_dir?: string; styles?: WmStyle[]; style?: WmStyle }
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** POST /watermark/upload：水印图片 base64 → 落 <ws>/assets/watermark/，返回相对路径。 */
export async function uploadWatermarkImage(
  engineAddr: string, token: string | undefined,
  payload: { name: string; data: string; assets_dir?: string },
): Promise<{ ok?: boolean; error?: string; name?: string; path?: string; bytes?: number }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/watermark/upload', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as
    { ok?: boolean; error?: string; name?: string; path?: string; bytes?: number }
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/* ---------------- D89-N1：作业包（pack） ---------------- */

export interface PackPadRef { padId: string; tag?: string }
export interface Pack {
  id: string; name?: string; term?: string; class_dir?: string
  pads?: PackPadRef[]; note?: string; updatedAt?: string; schema?: number
}

/** GET /packs：列出 workspace 下的作业包。 */
export async function fetchPacks(
  engineAddr: string, token?: string,
): Promise<{ ok?: boolean; packs?: Pack[] }> {
  const base = normalizeEngineAddr(engineAddr)
  return (await getJson2(engineUrlWithToken(base, '/packs', token))) as { ok?: boolean; packs?: Pack[] }
}

/** GET /pack/<id>：读取单个作业包。 */
export async function fetchPack(
  engineAddr: string, token: string | undefined, id: string,
): Promise<Pack & { ok?: boolean; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  return (await getJson2(engineUrlWithToken(base, `/pack/${encodeURIComponent(id)}`, token))) as
    Pack & { ok?: boolean; error?: string }
}

/** POST /pack：保存/删除/重命名作业包（action）。 */
export async function savePack(
  engineAddr: string, token: string | undefined,
  payload: { action?: 'save' | 'delete' | 'rename'; id: string; new_id?: string; pack?: Partial<Pack> },
): Promise<{ ok?: boolean; error?: string; pack?: Pack; packs?: Pack[] }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/pack', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as
    { ok?: boolean; error?: string; pack?: Pack; packs?: Pack[] }
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/* ---------------- D120：roster / 作业纸落盘（路径由引擎权威决定） ---------------- */

/** POST /roster/write：把名单写到 `<ws>/<class_dir>/roster/roster.xlsx`。 */
export async function saveRosterToEngine(
  engineAddr: string, token: string | undefined,
  payload: { classDir: string; students: Array<{ name: string; number?: string
    class?: string; tag?: string }>
    /** D124：班级名（RosterClass.name）与班级 id，供引擎体检比对目录名 */
    className?: string; classId?: string
    /** D172：当前关联的作业包 id —— 引擎据此把 roster 历史副本命名为
     *  `roster/history/roster__<packId>__<ts>.xlsx`（tag 随包变动，需可回溯） */
    packId?: string },
): Promise<{ ok?: boolean; path?: string; count?: number; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/roster/write', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as { ok?: boolean; path?: string; count?: number; error?: string }
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/* ---------------- D168：作业包快照（roster-tags / submissions） ---------------- */

export interface TagsSnapshot {
  ok?: boolean
  classDir?: string
  packId?: string
  generatedAt?: string
  /** recompute-tags（重算并打 tag 时写入）/ auto-at-grade（批阅时补写）/ manual-refresh / manual-tags */
  source?: string
  students?: Array<{ number: string; name: string; tag: string; composite?: number
    /** D241：该 tag 是否由教师手动覆盖（批量/逐生/审计），用于快照溯源。 */
    manualTag?: boolean; punish?: boolean }>
  tagCounts?: Record<string, number>
  diff?: {
    changed: boolean
    added: Array<{ number: string; name: string }>
    removed: Array<{ number: string; name: string }>
    tagChanged: Array<{ number: string; name: string; from: string; to: string }>
  }
  missing?: boolean
  error?: string
}

/** POST /roster/tags-snapshot：把「学生→tag」冻结成某作业包的快照。 */
export async function saveTagsSnapshot(
  engineAddr: string, token: string | undefined,
  payload: { classDir: string; packId: string
    students: Array<{ number?: string; name: string; tag?: string; composite?: number
      manualTag?: boolean; punish?: boolean }>
    source?: string; force?: boolean },
): Promise<{ ok?: boolean; path?: string; count?: number; created?: boolean
             skipped?: string; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  let res: Response
  try {
    res = await fetch(engineUrlWithToken(base, '/roster/tags-snapshot', token), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
  } catch (e) {
    // 引擎离线/被防火墙拦截，或旧引擎在该路由上异常断流：给出可操作信息，
    // 不再把浏览器底层的裸 "Failed to fetch" 直接抛给教师。
    return { ok: false,
             error: `引擎未连接或快照接口中断（${base}）：${String((e as Error)?.message || e)}` }
  }
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) {
    return { ok: false, error: `快照接口 HTTP ${res.status}（引擎可能版本过旧或写盘失败）` }
  }
  return o
}

/** GET /roster/tags-snapshot：无 packId 列全部快照；有 packId 返回明细 + 与当前 roster 的差异。 */
export async function fetchTagsSnapshot(
  engineAddr: string, token: string | undefined,
  classDir: string, packId = '',
): Promise<TagsSnapshot & { items?: Array<{ packId: string; generatedAt: string
  source: string; count: number }> }> {
  const qs = new URLSearchParams({ classDir })
  if (packId) qs.set('packId', packId)
  const base = normalizeEngineAddr(engineAddr)
  try {
    return (await getJson2(engineUrlWithToken(
      base, `/roster/tags-snapshot?${qs.toString()}`, token))) as any
  } catch {
    return { ok: false, items: [] }
  }
}

/** GET /grade/submissions：作答名单 + 提交率（分母 = roster-tags 快照）。 */
export async function fetchSubmissions(
  engineAddr: string, token: string | undefined, classDir: string, packId: string,
): Promise<{ ok?: boolean
  submissions?: { ok?: boolean; missing?: boolean
    submitted?: Array<{ number: string; name: string; tag: string
                        images: string[]; imageCount: number }>
    unrecognized?: string[] }
  stats?: { ok?: boolean; byTag?: Record<string, { expected: number
    submitted: number; rate: number }>
    total?: { expected: number; submitted: number; rate: number }
    unrecognized?: number; error?: string } }> {
  const qs = new URLSearchParams({ classDir, packId })
  const base = normalizeEngineAddr(engineAddr)
  try {
    return (await getJson2(engineUrlWithToken(
      base, `/grade/submissions?${qs.toString()}`, token))) as any
  } catch {
    return { ok: false }
  }
}

/* ---------------- D168：知识点失误统计 / 共现分析 ---------------- */

export interface ErrorRateItem {
  term: string
  /** 加权失误率（次/人）：Σ_tag [该 tag 失误率 × 该 tag 提交人数占比] */
  rate: number
  /** 分 tag 明细（教师 §1.3.1：放大细节时要看） */
  byTag: Record<string, number>
  errorCount: number
  errStudents: number
  questions: string[]
}

export interface ErrorRateReport {
  ok?: boolean
  items?: ErrorRateItem[]
  weights?: Record<string, number>
  totalSubmitted?: number
  confidence?: { level: 'ok' | 'low'; reasons: string[] }
  unclassified?: Record<string, number>
  crossPack?: { terms: Record<string, { rate: number; errorCount: number
    totalQuestions: number; packs: Record<string, number> }>
    totalQuestions: number }
  perPack?: Array<{ packId: string; classDir: string
    byTerm: Record<string, number>; totalQuestions: number; submitted: number }>
  sources?: string[]
  /** snapshot（用 roster 快照，可复现）/ roster（无快照回落当前名单） */
  tagSource?: string
  submittedByTag?: Record<string, number>
  error?: string
}

export interface CooccurrenceGraph {
  total: number
  combos: Array<{ terms: string[]; count: number; rate: number; association: number }>
}

/** GET /analysis/errors：加权失误率（多班 × 多包 × 多 tag 组合）。 */
export async function fetchErrorRates(
  engineAddr: string, token: string | undefined,
  q: { classes: string[]; packs: string[]; tags?: string[]; onlyKnown?: boolean },
): Promise<ErrorRateReport> {
  const qs = new URLSearchParams({
    classes: q.classes.join(','), packs: q.packs.join(','),
  })
  if (q.tags?.length) qs.set('tags', q.tags.join(','))
  if (q.onlyKnown === false) qs.set('onlyKnown', '0')
  const base = normalizeEngineAddr(engineAddr)
  try {
    return (await getJson2(engineUrlWithToken(
      base, `/analysis/errors?${qs.toString()}`, token))) as any
  } catch (e) {
    return { ok: false, error: String((e as Error).message || e) }
  }
}

/** GET /analysis/cooccurrence：共现（每 tag 一张图）+ 自然聚类。 */
export async function fetchCooccurrence(
  engineAddr: string, token: string | undefined,
  q: { classes: string[]; packs: string[]; tags?: string[]; n?: number },
): Promise<{ ok?: boolean
  graphs?: { overall: CooccurrenceGraph; byTag: Record<string, CooccurrenceGraph>
             tags: string[] }
  clusters?: { clusters: Array<{ id: string; members: string[]; size: number }>
               edges: Array<{ a: string; b: string; count: number; association: number }> }
  sources?: string[]; error?: string }> {
  const qs = new URLSearchParams({
    classes: q.classes.join(','), packs: q.packs.join(','),
  })
  if (q.tags?.length) qs.set('tags', q.tags.join(','))
  if (q.n) qs.set('n', String(q.n))
  const base = normalizeEngineAddr(engineAddr)
  try {
    return (await getJson2(engineUrlWithToken(
      base, `/analysis/cooccurrence?${qs.toString()}`, token))) as any
  } catch (e) {
    return { ok: false, error: String((e as Error).message || e) }
  }
}

/** GET /analysis/chart：让引擎出图（PNG）。kind=bar|network。
 *  D168-B3：**引擎算数 + 出图**，前端只显示，不重写算法（docs/113 §5.3）。 */
export async function buildAnalysisChart(
  engineAddr: string, token: string | undefined,
  q: { classes: string[]; packs: string[]; tags?: string[]; kind?: 'bar' | 'network'; n?: number },
): Promise<{ ok?: boolean; url?: string; file?: string; bytes?: number
  needViz?: boolean; error?: string }> {
  const qs = new URLSearchParams({
    classes: q.classes.join(','), packs: q.packs.join(','), kind: q.kind || 'bar',
  })
  if (q.tags?.length) qs.set('tags', q.tags.join(','))
  if (q.n) qs.set('n', String(q.n))
  const base = normalizeEngineAddr(engineAddr)
  try {
    return (await getJson2(engineUrlWithToken(
      base, `/analysis/chart?${qs.toString()}`, token))) as any
  } catch (e) {
    return { ok: false, error: String((e as Error).message || e) }
  }
}

/** 图表 URL 转成可直接放进 <img src> 的绝对地址（带 token）。 */
export function analysisChartSrc(
  engineAddr: string, token: string | undefined, url: string,
): string {
  const base = normalizeEngineAddr(engineAddr)
  const abs = url.startsWith('http') ? url : `${base}${url}`
  return token ? engineUrlWithToken(abs, '', token) : abs
}

/* ---------------- D168-B5：例题库 + 标准共现图 ---------------- */

export interface ExamplesSummary {
  ok?: boolean
  kind?: string
  chapters?: Record<string, number>
  count?: number
  terms?: number
  /** 少于 2 条画不出共现 */
  ready?: boolean
  at?: string
}

/** GET /kb/examples：例题库概览（标准共现图的数据源）。 */
export async function fetchExamplesSummary(
  engineAddr: string, token: string | undefined,
): Promise<ExamplesSummary> {
  const base = normalizeEngineAddr(engineAddr)
  try {
    return (await getJson2(engineUrlWithToken(base, '/kb/examples', token))) as any
  } catch {
    return { ok: false, count: 0, ready: false }
  }
}

/** POST /kb/examples/import：把 Atopia `example-extract` 产物导入例题库（**必须确认**）。 */
export async function importExamples(
  engineAddr: string, token: string | undefined,
  payload: { data?: any; feature?: string; file?: string; chap?: string
             replace?: boolean; confirm: string },
): Promise<{ ok?: boolean; count?: number; total?: number; path?: string
             error?: string; denied?: boolean }> {
  const res = await fetch(engineUrlWithToken(
    normalizeEngineAddr(engineAddr), '/kb/examples/import', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** GET /analysis/standard-cooccurrence：**标准共现图**（数据源=例题，反映授课结构）。
 *  注意与 `/analysis/cooccurrence`（作答共现图，反映学生错误）语义不同。 */
export async function fetchStandardCooccurrence(
  engineAddr: string, token: string | undefined, n = 2,
): Promise<{ ok?: boolean; graphs?: { overall: CooccurrenceGraph; byTag: Record<string, CooccurrenceGraph>
    tags: string[] }
  clusters?: { clusters: Array<{ id: string; members: string[]; size: number }> }
  summary?: ExamplesSummary; needExamples?: boolean; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  try {
    return (await getJson2(engineUrlWithToken(
      base, `/analysis/standard-cooccurrence?n=${n}`, token))) as any
  } catch (e) {
    return { ok: false, error: String((e as Error).message || e) }
  }
}

/** GET /roster/read?classDir=：从磁盘读回名单（localStorage 丢失时恢复）。 */
export async function fetchRosterFromEngine(
  engineAddr: string, token: string | undefined, classDir: string,
): Promise<{ ok?: boolean; students?: Array<{ name: string; number?: string; class?: string; tag?: string }>
  count?: number; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  try {
    return (await getJson2(engineUrlWithToken(
      base, `/roster/read?classDir=${encodeURIComponent(classDir)}`, token))) as
      { ok?: boolean; students?: Array<{ name: string; number?: string; class?: string; tag?: string }>
        count?: number; error?: string }
  } catch {
    return { ok: false, error: '引擎不可达' }
  }
}

/** POST /taskpad/save：作业纸落盘 `<ws>/tasks/<padId>.taskpad.json`。 */
export async function saveTaskpadToEngine(
  engineAddr: string, token: string | undefined, taskpad: Record<string, unknown>,
): Promise<{ ok?: boolean; path?: string; id?: string; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/taskpad/save', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ taskpad }),
  })
  const o = (await res.json().catch(() => ({}))) as { ok?: boolean; path?: string; id?: string; error?: string }
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** D124：POST /workspace/fix-class-dirs —— 按班级名修正目录名（兼容期）。 */
export async function fixClassDirs(
  engineAddr: string, token: string | undefined, apply: boolean,
): Promise<{ ok?: boolean; renamed?: Array<{ dir: string; className: string }>
  conflict?: Array<{ dir: string; className: string; reason: string }>
  unknown?: Array<{ dir: string }>
  summary?: { renamed: number; conflict: number; unknown: number }; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/workspace/fix-class-dirs', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apply }),
  })
  const o = (await res.json().catch(() => ({}))) as
    { ok?: boolean; renamed?: Array<{ dir: string; className: string }>
      conflict?: Array<{ dir: string; className: string; reason: string }>
      unknown?: Array<{ dir: string }>
      summary?: { renamed: number; conflict: number; unknown: number }; error?: string }
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** D122：POST /workspace/clean-migrated —— 清理「已迁移完成」的源（sha256 一致才删）。 */
export async function cleanMigratedSources(
  engineAddr: string, token: string | undefined, apply: boolean,
): Promise<{ ok?: boolean; removable?: Array<{ path: string; files: number; bytes: number }>
  blocked?: Array<{ path: string; reason: string }>
  summary?: { removable: number; blocked: number; bytes: number }; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/workspace/clean-migrated', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apply }),
  })
  const o = (await res.json().catch(() => ({}))) as
    { ok?: boolean; removable?: Array<{ path: string; files: number; bytes: number }>
      blocked?: Array<{ path: string; reason: string }>
      summary?: { removable: number; blocked: number; bytes: number }; error?: string }
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** D121：POST /workspace/clean-junk —— 清理假目录（含真实产物的一律拒绝）。 */
export async function cleanWorkspaceJunk(
  engineAddr: string, token: string | undefined, apply: boolean,
): Promise<{ ok?: boolean; deletable?: Array<{ path: string; files: number; bytes: number }>
  protected?: Array<{ path: string; realArtifactBatches: string[] }>
  summary?: { deletable: number; protected: number; bytes: number }; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/workspace/clean-junk', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apply }),
  })
  const o = (await res.json().catch(() => ({}))) as
    { ok?: boolean; deletable?: Array<{ path: string; files: number; bytes: number }>
      protected?: Array<{ path: string; realArtifactBatches: string[] }>
      summary?: { deletable: number; protected: number; bytes: number }; error?: string }
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** D121：POST /workspace/backup —— 一键备份（含 PWA localStorage 导出；密钥由引擎脱敏）。 */
export async function backupWorkspace(
  engineAddr: string, token: string | undefined,
  browser: Record<string, unknown>,
): Promise<{ ok?: boolean; path?: string; human?: string; secretCheck?: { ok?: boolean }
  error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/workspace/backup', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ browser }),
  })
  const o = (await res.json().catch(() => ({}))) as
    { ok?: boolean; path?: string; human?: string; secretCheck?: { ok?: boolean }; error?: string }
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** D121：把 PWA 的关键 localStorage 打成一个对象（交给引擎备份）。 */
export function collectBrowserData(): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  // D121：必须覆盖**所有会丢就找不回**的浏览器数据：
  // 名单/题库/作业纸/作业包/设置 + 水印素材/水印样式/题图素材（后三者是教师上传的图片，丢了不可恢复）
  const keys: Array<[string, string]> = [
    ['roster-classes.v2', 'assignment-assistant.roster-classes.v2'],
    ['roster.v1', 'assignment-assistant.roster.v1'],
    ['kb.v1', 'assignment-assistant.kb.v1'],
    ['taskpads', 'assignment-assistant.taskpads.v1'],
    ['packs', 'assignment-assistant.packs.v1'],
    ['settings', 'assignment-assistant.settings.v1'],
    ['watermarkAssets', 'assignment-assistant.watermark.assets.v1'],
    ['watermarkStyles', 'assignment-assistant.watermark.styles.v1'],
    ['figAssets', 'assignment-assistant.fig.assets.v1'],
  ]
  for (const [name, key] of keys) {
    try {
      const raw = localStorage.getItem(key)
      if (raw) out[name] = JSON.parse(raw)
    } catch { /* 非 JSON 或不可读 → 跳过 */ }
  }
  return out
}

/** POST /workspace/fix-layout：迁移 kb/ 下的错位目录（D120）。 */
export async function fixWorkspaceLayout(
  engineAddr: string, token: string | undefined, apply: boolean,
  /** D122：true = 迁移后删源（默认只复制） */
  move = false,
): Promise<{ ok?: boolean; summary?: { moved: number; skipped: number; violations: number
  removedSrc?: number }; moved?: Array<{ from: string; to: string }>; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/workspace/fix-layout', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apply, move }),
  })
  const o = (await res.json().catch(() => ({}))) as
    { ok?: boolean; summary?: { moved: number; skipped: number; violations: number }
      moved?: Array<{ from: string; to: string }>; error?: string }
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/* ---------------- D89-N3/N4：题目 solution 多版本 ---------------- */

export interface SolutionVersion {
  id: string; text: string; source?: string; model?: string; at?: string; pinned?: boolean
}
export interface SolutionDoc {
  qid: string; kb?: string; chap?: string; versions?: SolutionVersion[]
  ok?: boolean; error?: string
}

/** GET /kb/solutions/<qid>：读某题全部答案版本。
 *  D110：带上 `kb`/`chap`，避免不同章节的同号题（chap04/c1 vs chap05/c1）读到同一份答案。 */
export async function fetchKbSolutions(
  engineAddr: string, token: string | undefined, qid: string,
  scope: { kb?: string; chap?: string } = {},
): Promise<SolutionDoc> {
  const base = normalizeEngineAddr(engineAddr)
  const qs = new URLSearchParams()
  if (scope.kb) qs.set('kb', scope.kb)
  if (scope.chap) qs.set('chap', scope.chap)
  const path = `/kb/solutions/${encodeURIComponent(qid)}${qs.toString() ? `?${qs}` : ''}`
  try {
    return (await getJson2(engineUrlWithToken(base, path, token))) as SolutionDoc
  } catch {
    return { qid, versions: [] }
  }
}

/* ---------------- D166：知识点（与参考答案版本库同构） ---------------- */

export interface RelatedVersion {
  id: string
  terms: string[]
  source: 'ai' | 'human' | string
  model?: string
  at?: string
  note?: string
}

export interface RelatedDoc {
  ok?: boolean
  kb?: string
  chap?: string
  qid?: string
  /** 生效知识点（逗号分隔字符串，与 xlsx `related` 列同写法） */
  related?: string
  terms?: string[]
  versions?: RelatedVersion[]
  /** AI 建议（尚未采纳） */
  suggested?: string
  pinned_by?: string
  pinnedVersion?: string
  /** 命中的受控词表术语 */
  vocabHits?: string[]
  /** 词表外术语（建议再整理时归一） */
  vocabMisses?: string[]
  /** 无版本记录、来自 xlsx `related` 旧列 */
  fromKbFallback?: boolean
  error?: string
}

/** GET /kb/related/<qid>：知识点完整视图（版本 / 来源 / 词表命中）。 */
export async function fetchKbRelated(
  engineAddr: string, token: string | undefined, qid: string,
  scope: { kb?: string; chap?: string; fallback?: string } = {},
): Promise<RelatedDoc> {
  const base = normalizeEngineAddr(engineAddr)
  const qs = new URLSearchParams()
  if (scope.kb) qs.set('kb', scope.kb)
  if (scope.chap) qs.set('chap', scope.chap)
  if (scope.fallback) qs.set('fallback', scope.fallback)
  const path = `/kb/related/${encodeURIComponent(qid)}${qs.toString() ? `?${qs}` : ''}`
  try {
    return (await getJson2(engineUrlWithToken(base, path, token))) as RelatedDoc
  } catch {
    return { qid, terms: [], versions: [] }
  }
}

/** POST /kb/related/apply：写入知识点（引擎侧追加版本 + 快照）。 */
export async function applyKbRelated(
  engineAddr: string, token: string | undefined,
  payload: { kb: string; chap: string; qid: string; terms: string[]
             source?: string; note?: string },
): Promise<{ ok?: boolean; written?: number; error?: string; snapshot?: string[] }> {
  const res = await fetch(engineUrlWithToken(
    normalizeEngineAddr(engineAddr), '/kb/related/apply', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

export interface RelatedTidyItem {
  qid: string
  kb: string
  chap: string
  note?: string
  diff: { before: string[]; after: string[]; added: string[]; removed: string[]
          merged_from: string[]; dropped: string[]; changed: boolean }
}

/** POST /kb/related/tidy：AI 再整理知识点（**只产出建议**，不落盘）。 */
export async function tidyKbRelated(
  engineAddr: string, token: string | undefined,
  payload: { kb: string; chap?: string; ids?: string[]; force?: boolean; model?: string },
): Promise<{ ok?: boolean; items?: RelatedTidyItem[]; skipped?: any[]
             planned?: number; returned?: number; error?: string; note?: string }> {
  const res = await fetch(engineUrlWithToken(
    normalizeEngineAddr(engineAddr), '/kb/related/tidy', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** POST /kb/related/tidy/apply：把教师**勾选后**的整理结果写回。 */
export async function applyKbRelatedTidy(
  engineAddr: string, token: string | undefined,
  items: { qid: string; kb: string; chap: string; terms: string[]; note?: string }[],
): Promise<{ ok?: boolean; written?: number; error?: string }> {
  const res = await fetch(engineUrlWithToken(
    normalizeEngineAddr(engineAddr), '/kb/related/tidy/apply', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items }),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** D110：作用域键（与引擎 `solutions.scope_id` 同口径）：`kb__chap__qid`。 */
export function solutionScopeKey(qid: string, kb?: string, chap?: string): string {
  const clean = (v?: string) => String(v ?? '').trim().replace(/[\/]/g, '-').replace(/__+/g, '_')
  const q = clean(qid)
  const k = clean(kb)
  const c = clean(chap)
  if (k && c) return `${k}__${c}__${q}`
  if (k) return `${k}__${q}`
  return q
}

/** D100-T2：`GET /kb/solutions`（无 qid）→ 全库生效答案索引 {qid: {text,source,version,from,...}}。
 *  引擎离线/未实现时返回空索引（调用方回落 xlsx `solution` 列，行为同 D100 前）。 */
export interface KbSolutionEntry extends SolutionVersion {
  /** 引擎 `effective_map` 额外回填的版本号别名（= version）。 */
  id: string
  version?: string; from?: string; pinned?: boolean
  n_versions?: number; ai_versions?: number
  /** D110：同一 qid 出现在多章时，按 qid 的旧索引只有一条且被标记 ambiguous。 */
  ambiguous?: boolean
  /** D110：作用域回填（来自版本库文档）。 */
  qid?: string; kb?: string; chap?: string
}
export interface KbSolutionIndex {
  ok?: boolean
  /** 按 qid（兼容旧数据；跨章同号时只有一条且 `ambiguous=true`） */
  effective?: Record<string, KbSolutionEntry>
  /** D110：按 `kb__chap__qid` 精确索引（优先使用） */
  effectiveByKey?: Record<string, KbSolutionEntry>
  digest?: number; error?: string
}

export async function fetchKbSolutionIndex(
  engineAddr: string, token?: string,
): Promise<KbSolutionIndex> {
  const base = normalizeEngineAddr(engineAddr)
  try {
    return (await getJson2(engineUrlWithToken(base, '/kb/solutions', token))) as KbSolutionIndex
  } catch {
    return { ok: false, effective: {}, effectiveByKey: {} }
  }
}

/** D105：拉取**原始**版本库文档列表（`GET /kb/solutions?raw=1`），供交付包打包。 */
export async function fetchKbSolutionsRaw(
  engineAddr: string, token?: string,
): Promise<Array<SolutionDoc & { qid: string }>> {
  const base = normalizeEngineAddr(engineAddr)
  try {
    const o = (await getJson2(engineUrlWithToken(base, '/kb/solutions?raw=1', token))) as
      { items?: Array<SolutionDoc & { qid: string }> }
    return o?.items ?? []
  } catch {
    return []
  }
}

/** POST /kb/solution：追加/置顶/删除某题的某版本（action = add|pin|rm）。 */
export async function mutateKbSolution(
  engineAddr: string, token: string | undefined,
  payload: { action?: 'add' | 'pin' | 'rm'; qid: string; text?: string; source?: string
    model?: string; kb?: string; chap?: string; pin?: boolean; version?: string },
): Promise<{ ok?: boolean; error?: string; solutions?: SolutionDoc; added?: SolutionVersion }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/kb/solution', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as
    { ok?: boolean; error?: string; solutions?: SolutionDoc; added?: SolutionVersion }
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/* ---------------- D89-N5：题库 AI 作答 ---------------- */

/** POST /kb/ai-solve：题库题目 AI 作答（返回 job_id；dry-run 也走 job 流）。 */
export async function startKbAiSolve(
  engineAddr: string, token: string | undefined,
  payload: { kb?: string; chap?: string; ids?: string[]; model?: string; pin?: boolean; apply?: boolean
    /** D104：教师额外作答要求（如「请画出示意图」「输出为 HTML」） */
    requirement?: string
    /** D108：提示词模板 id（优先于 requirement） */
    requirementTemplate?: string
    /** D110：显式确认「整库作答」（未给 chap/ids 时必须为 true，否则引擎 400） */
    all?: boolean
    /** D133：同时生成「评阅要点 + 知识点」（带题型规则摘要，写入同一版本） */
    withRubric?: boolean
    /** D133：生成后直接置顶（默认**不**置顶——未确认的要点不该抢生效答案） */
    pinRubric?: boolean
    /** D152：把 AI 产出的知识点写回题库（走 apply_related，改前自动快照） */
    tagKnowledge?: boolean },
): Promise<string> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/kb/ai-solve', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try { const o = (await res.json()) as { error?: string }; if (o?.error) detail = o.error } catch { /* keep */ }
    throw new Error(detail)
  }
  const o = (await res.json()) as { ok?: boolean; job_id?: string; error?: string }
  if (!o?.ok || !o.job_id) throw new Error(o?.error || '未返回 job_id')
  return o.job_id
}

/* ---------------- D108：AI 作答要求提示词模板 ---------------- */

export interface PromptTemplate {
  id: string; name: string; text: string
  default?: boolean; builtin?: boolean; updatedAt?: string
}

/** GET /prompts/ai-solve：列出模板库 + 默认模板 id。 */
export async function fetchPromptTemplates(
  engineAddr: string, token?: string,
): Promise<{ ok?: boolean; items?: PromptTemplate[]; default?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  try {
    return (await getJson2(engineUrlWithToken(base, '/prompts/ai-solve', token))) as
      { ok?: boolean; items?: PromptTemplate[]; default?: string }
  } catch {
    return { ok: false, items: [] }
  }
}

/** POST /prompts/ai-solve：保存/删除/设为默认。 */
export async function mutatePromptTemplate(
  engineAddr: string, token: string | undefined,
  payload: { action?: 'save' | 'delete' | 'set_default'; id: string
    name?: string; text?: string; default?: boolean },
): Promise<{ ok?: boolean; error?: string; items?: PromptTemplate[]; default?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  let res: Response
  try {
    res = await fetch(engineUrlWithToken(base, '/prompts/ai-solve', token), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
  } catch {
    // 引擎未启动/被防火墙拦截：给出可操作提示，而不是裸 "Failed to fetch"
    return { ok: false, error: `引擎未连接（${base}），请先启动 assist serve 后重试` }
  }
  const o = (await res.json().catch(() => ({}))) as
    { ok?: boolean; error?: string; items?: PromptTemplate[]; default?: string }
  if (!res.ok && !o?.error) return { ok: false, error: `HTTP ${res.status}` }
  return o
}

/** D125：按段测试 LLM 配置（转录=多模态 / 评阅=纯文本）。 */
export async function testLlmStages(
  engineAddr: string, token: string | undefined,
  stage: 'both' | 'transcription' | 'evaluation' = 'both',
  opts: { provider?: string; model?: string } = {},
): Promise<{ ok?: boolean; results?: Array<Record<string, unknown>>; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/llm/test', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ stage, provider: opts.provider || '', model: opts.model || '' }),
  })
  const o = (await res.json().catch(() => ({}))) as
    { ok?: boolean; results?: Array<Record<string, unknown>>; error?: string }
  // D127：服务端改为始终 200 + ok:false；这里只兜底非 JSON 的传输错误，
  // 不再把"测试没通过"变成一句没有信息量的 `HTTP 400`。
  if (!res.ok && !o?.error && !o?.results) throw new Error(`HTTP ${res.status}`)
  return o
}

/* ---------------- D90：LLM Playground ---------------- */

export interface PlaygroundRecord {
  id: string; folder?: string; at?: string; provider?: string; model?: string
  temperature?: number | null; mode?: string; batchGroup?: string
  question?: string; attachments?: string[]; answer?: string; notes?: string[]; error?: string
}

/** POST /playground/upload：附件 base64 → workspace 运行目录，返回落盘路径。 */
export async function uploadPlaygroundAttachment(
  engineAddr: string, token: string | undefined,
  payload: { name: string; data: string; group?: string },
): Promise<{ ok?: boolean; error?: string; name?: string; kind?: string; path?: string; bytes?: number }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/playground/upload', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** POST /playground/ask：单次调用（无多轮上下文）；返回 {ok, answer, recordId}。 */
export async function playgroundAsk(
  engineAddr: string, token: string | undefined,
  payload: { question: string; attachments?: string[]; provider?: string; model?: string
    system?: string; temperature?: number | null; maxTokens?: number; folder?: string; save?: boolean },
): Promise<{ ok?: boolean; answer?: string; model?: string; recordId?: string; error?: string; notes?: string[] }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/playground/ask', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      question: payload.question, attachments: payload.attachments,
      provider: payload.provider, model: payload.model, system: payload.system,
      temperature: payload.temperature, max_tokens: payload.maxTokens, folder: payload.folder,
      save: payload.save !== false,
    }),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** POST /playground/batch：批量发送（逐条独立调用）。 */
export async function playgroundBatch(
  engineAddr: string, token: string | undefined,
  payload: { questions: string[]; attachments?: string[]; provider?: string; model?: string
    folder?: string; workers?: number; save?: boolean },
): Promise<{ ok?: boolean; groupId?: string; total?: number; succeeded?: number
    results?: { ok?: boolean; question?: string; answer?: string; error?: string; recordId?: string }[]
    error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/playground/batch', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** GET /playground/records：记录 + 文件夹。 */
export async function fetchPlaygroundRecords(
  engineAddr: string, token?: string,
): Promise<{ ok?: boolean; records?: PlaygroundRecord[]; folders?: string[] }> {
  const base = normalizeEngineAddr(engineAddr)
  return (await getJson2(engineUrlWithToken(base, '/playground/records', token))) as any
}

/** POST /playground/record：删除/移动/保存记录。 */
export async function mutatePlaygroundRecord(
  engineAddr: string, token: string | undefined,
  payload: { action?: 'save' | 'delete' | 'move'; id?: string; ids?: string[]; folder?: string
    record?: Partial<PlaygroundRecord> },
): Promise<{ ok?: boolean; error?: string; records?: PlaygroundRecord[] }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/playground/record', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** POST /playground/folder：新建/删除/重命名文件夹。 */
export async function mutatePlaygroundFolder(
  engineAddr: string, token: string | undefined,
  payload: { action?: 'new' | 'delete' | 'rename'; name: string; new_name?: string },
): Promise<{ ok?: boolean; error?: string; folders?: string[] }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/playground/folder', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/* ---------------- D92-R3：题库目录（下拉数据源） ---------------- */

export interface KbCatalogId { id: string; content?: string }
export interface KbCatalogChapter { chap: string; count: number; ids: KbCatalogId[] }
export interface KbCatalogKind { kind: string; chapters: KbCatalogChapter[] }

/** GET /kb/catalog：题库 kind/章节/题号[+内容]。 */
export async function fetchKbCatalog(
  engineAddr: string, token?: string,
): Promise<{ ok?: boolean; kinds?: KbCatalogKind[]; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  try {
    // D226：题库目录必须绕开浏览器缓存；教师刚写回 xlsx 后，AI+ 的题目预览应立刻可见。
    const url = engineUrlWithToken(base, `/kb/catalog?_=${Date.now()}`, token)
    return (await getJson2(url, {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    })) as { ok?: boolean; kinds?: KbCatalogKind[]; error?: string }
  } catch (e) {
    // D162：**不再静默返回空**（否则章节下拉空白且无任何提示，极难排查）
    return { ok: false, kinds: [], error: String((e as Error).message || e) }
  }
}

/* ---------------- D92-R4：按草稿（双套+模式）逐生生成报告 ---------------- */

/** POST /xxt/grade/render-from-drafts：按本地双套草稿逐生生成报告（人工在前+附件AI+修订标红）。 */
export async function renderReportsFromDrafts(
  engineAddr: string, token: string | undefined,
  payload: { classId: string; workId: string; taskId?: string; classDir?: string
    withReportPng?: boolean; reason?: string
    /** D194：只重做这些学生（姓名或草稿 key）。 */
    only?: string[]
    /** D194：续做——已有报告的学生跳过。 */
    resume?: boolean
    /** D195：只做范围核对（不渲染）。 */
    scopeOnly?: boolean
    /** D195：平台名单姓名，用于指出“有行但无草稿”的学生。 */
    students?: string[] },
): Promise<{ ok?: boolean; partial?: boolean; busy?: boolean; error?: string
  count?: number; dir?: string; total?: number; hint?: string
  versionsFile?: string
  failed?: { key?: string; student?: string; error?: string }[]
  skipped?: { key?: string; student?: string; reason?: string; version?: string }[]
  /** D195：范围核对结果（scopeOnly=true 时返回）。 */
  draftCount?: number; studentCount?: number
  students?: string[]
  duplicateKeys?: Record<string, string[]>
  missingDraft?: string[]
  notInList?: string[]
  reports?: { key?: string; student?: string; kind?: string; revised?: boolean; png?: boolean
    version?: string; tag?: string; changed?: boolean }[] }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/grade/render-from-drafts', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** D194：只读报告生成进度（中断后判断“已生成 X/Y、可续做”）。 */
export interface XxtReportProgress {
  ok?: boolean
  exists?: boolean
  state?: string
  total?: number
  done?: string[]
  failed?: { key?: string; student?: string; error?: string }[]
  skipped?: { student?: string; reason?: string }[]
  startedAt?: string
  updatedAt?: string
  finishedAt?: string
  dir?: string
}

export async function fetchReportProgress(
  engineAddr: string, token: string | undefined,
  payload: { classId: string; workId: string; taskId?: string; classDir?: string },
): Promise<XxtReportProgress> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/grade/render-from-drafts', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, progressOnly: true }),
  })
  return (await res.json().catch(() => ({ ok: false }))) as XxtReportProgress
}

/** D195：清理“重复/不在名单”的报告文件（只动 reports/；默认 dryRun=true）。 */
export async function cleanupXxtReports(
  engineAddr: string, token: string | undefined,
  payload: { classDir: string; taskId: string; students?: string[]; dryRun?: boolean },
): Promise<{ ok?: boolean; error?: string; count?: number; dryRun?: boolean
  removed?: { name?: string; reason?: string }[]; kept?: string[]
  /** D197：版本索引同步清理结果（旧实现只删文件、索引会一直保留旧批次）。 */
  indexRemoved?: number; indexBefore?: number; indexAfter?: number
  indexRemovedItems?: { student?: string; version?: string; reason?: string }[]
  /** D198：索引构成（区分“记录数”与“学生数”）。 */
  stats?: { totalRecords?: number; studentCount?: number; avgVersions?: number
    historyRecords?: number; orphanRecords?: number; orphanStudents?: string[] }
  /** D198：为什么没删 / 删了什么（人类可读）。 */
  hint?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/grade/report-cleanup', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** D198：压缩版本历史（每生保留最新 N 条；默认 dryRun）。 */
export async function compactXxtReportVersions(
  engineAddr: string, token: string | undefined,
  payload: { classDir: string; taskId: string; students?: string[]
    keepLatest?: number; dryRun?: boolean; deleteHistoryFiles?: boolean },
): Promise<{ ok?: boolean; error?: string; dryRun?: boolean; before?: number
  after?: number; removed?: number; filesDeleted?: number; students?: number
  removedItems?: { student?: string; version?: string; tag?: string }[] }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/grade/report-compact', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/* ---------- D193：上传对照表 + 报告版本历史（只读） ---------- */

export interface XxtUploadPreviewRow {
  student: string
  localScore?: number | null
  localCommentLength?: number
  reportVersion?: string
  reportTag?: string
  platformStatus?: string
  platformScore?: number | null
  platformCommentLength?: number | null
  decision?: string
  reason?: string
  needsConfirm?: boolean
  /** D196：平台是否已提交（未提交不上传批阅报告）。 */
  submitted?: boolean
  /** D196/D200：ready | no-report | no-draft | not-submitted。 */
  readyState?: string
  readyReason?: string
  /** D217：程序对齐结论（疑似错卷默认不上传）。 */
  alignVerdict?: string
  alignReason?: string
  alignBestTag?: string
  /** D200：报告图 / 批语文本 / 分数 三要素（决定上传什么）。 */
  hasImage?: boolean
  hasComment?: boolean
  hasScore?: boolean
  imageCount?: number
  uploadMode?: 'report-only' | 'text'
}

/** D196：上传就绪分类（只上传已提交且批语齐全的学生）。 */
export interface XxtUploadReadiness {
  ok?: boolean
  ready?: string[]
  /** 没有报告图/批语/分数（旧字段 noComment 保留兼容）。 */
  noReport?: string[]
  noComment?: string[]
  /** 有内容可传但批语文本为空（走“报告图+分数”模式即可）。 */
  emptyComment?: string[]
  /** D217：疑似错卷（默认不上传）。 */
  alignMismatch?: string[]
  noDraft?: string[]
  notSubmitted?: string[]
  summary?: Record<string, number>
  hint?: string
  rows?: XxtUploadPreviewRow[]
}

export interface XxtUploadPreview {
  ok?: boolean
  error?: string
  mode?: string
  rows?: XxtUploadPreviewRow[]
  summary?: { counts?: Record<string, number>; applied?: string[]; unchanged?: string[]
    skipped?: string[]; conflict?: string[]; failed?: string[]; ok?: boolean }
  readiness?: XxtUploadReadiness
  needComment?: string[]
  noReport?: string[]
  at?: string
  /** D210：平台状态缓存信息（命中时不重新开浏览器）。 */
  cache?: { hit?: boolean; ageSec?: number; maxAgeSec?: number
    fetchedAt?: string; stale?: boolean; hint?: string }
}

/** POST /xxt/grade/upload-preview：上传前对照表。
 *
 * `platform=true` 会打开批阅列表读取平台已批阅内容（较慢，但能给出 conflict/unchanged）；
 * 只读，不写平台任何内容。
 */
export async function fetchXxtUploadPreview(
  engineAddr: string, token: string | undefined,
  payload: { courseId?: string; classId: string; cpi?: string; workId: string
    classDir?: string; taskId?: string; student?: string; platform?: boolean
    /** D210：true=忽略本地缓存，重新读取平台状态。 */
    force?: boolean },
): Promise<XxtUploadPreview> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/grade/upload-preview', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as XxtUploadPreview
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

export interface XxtReportVersionRow {
  student?: string; version?: string; tag?: string; at?: string
  kind?: string; score?: number | null; files?: string[]; reason?: string
}

/** POST /xxt/grade/report-versions：报告内容哈希版本历史（只读，不回显正文）。 */
export async function fetchXxtReportVersions(
  engineAddr: string, token: string | undefined,
  payload: { classDir: string; taskId: string; student?: string; students?: string[]
    /** D199：逐生审核名单里的 key(workAnswerId)→姓名，用于把旧索引里的 wa_xxx 归一。 */
    keyToName?: Record<string, string> },
): Promise<{ ok?: boolean; error?: string; count?: number; dir?: string
  totalInIndex?: number; keptByRoster?: boolean; orphanCount?: number
  studentCount?: number; avgVersions?: number; historyRecords?: number
  /** D199：以逐生审核名单为基准的逐生状态（含“未生成”）。 */
  roster?: { student?: string; versionCount?: number; hasReport?: boolean
    version?: string; tag?: string; at?: string; kind?: string; score?: number | null }[]
  rosterCount?: number; reportedCount?: number
  missingReport?: string[]; unmatched?: string[]
  items?: XxtReportVersionRow[] }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/xxt/grade/report-versions', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/* ========== D130-T9：评阅规则卡（只读全量 + 数值可改 + 校验 + journal + 恢复默认） ========== */

export interface GradingRulesPayload {
  ok?: boolean
  error?: string
  rules?: Record<string, any>
  defaults?: Record<string, any>
  kinds?: string[]
  summaries?: Record<string, string>
  numericRanges?: Record<string, [number, number]>
  file?: string
}

export async function fetchGradingRules(
  engineAddr: string, token: string | undefined,
): Promise<GradingRulesPayload> {
  const base = normalizeEngineAddr(engineAddr)
  return (await getJson2(engineUrlWithToken(base, '/rules', token))) as GradingRulesPayload
}

export async function saveGradingRules(
  engineAddr: string, token: string | undefined, rules: Record<string, any>,
): Promise<{ ok?: boolean; error?: string; errors?: string[]; changes?: any[] }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/rules/save', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rules }),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error && !o?.errors) throw new Error(`HTTP ${res.status}`)
  return o
}

export async function resetGradingRules(
  engineAddr: string, token: string | undefined,
): Promise<{ ok?: boolean; error?: string; changes?: any[] }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/rules/reset', token), { method: 'POST' })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/* ========== D130-T10：逐生审核「📄 报告」页（iframe 预览已生成的报告 HTML） ========== */

/** 报告 HTML 的地址（iframe src）。引擎未生成报告时返回 404，iframe 内显示提示。 */
export function xxtGradeReportUrl(
  engineAddr: string, token: string | undefined,
  opts: { classDir: string; taskId: string; student: string },
): string {
  const base = normalizeEngineAddr(engineAddr)
  const qs = new URLSearchParams({ taskId: opts.taskId, student: opts.student })
  return engineUrlWithToken(
    base, `/grade/report/${encodeURIComponent(opts.classDir)}?${qs.toString()}`, token)
}

/* ========== D126-B：教师总结报告（统计数据供绘图；只给教师） ========== */

export interface TeacherReportStat {
  students: number
  avg: number
  min: number
  max: number
  manual: number
  substitution: number
  segments: Record<string, number>
  knowledge_errors: { term: string; students: number; rate: number
                      questions: string[]; examples: string[]
                      /** D138：章内主题（来自本章知识点清单；无则空串） */
                      topic?: string }[]
  /** D138：按主题归组；无主题时为空数组（界面退回扁平表） */
  byTopic?: { topic: string
              items: { term: string; students: number; rate: number
                       questions: string[]; topic?: string }[] }[]
  cooccurrence: { a: string; b: string; students: number; rate: number }[]
  question_rates: { id: string; students: number; avg_score: number
                    max_possible: number; rate: number }[]
  kind_stats: { kind: string; questions: number; avg_deduct: number
                total_deduct: number }[]
  missing: { term: string; students: number; rate: number }[]
  students_detail: { student: string; score: number; verdict: string }[]
}

export async function fetchTeacherReport(
  engineAddr: string, token: string | undefined,
  opts: { classDir: string; taskId: string; rebuild?: boolean
          /** D135：导出格式（png/pdf）；不传则不导图 */ export?: 'png' | 'pdf' },
): Promise<{ ok?: boolean; error?: string; hint?: string; stat?: TeacherReportStat
             markdown?: string; png?: string; pdf?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const qs = new URLSearchParams({ classDir: opts.classDir, taskId: opts.taskId })
  if (opts.rebuild) qs.set('rebuild', '1')
  if (opts.export) qs.set('export', opts.export)
  return (await getJson2(engineUrlWithToken(
    base, `/grade/teacher-report?${qs.toString()}`, token))) as any
}

/* ========== D131：课堂资料（章节清单 + 生效知识点清单，只读） ========== */

export interface MaterialsChap {
  chap: string
  sources: number
  extracted: number
  chars: number
  hasAiSuggest: boolean
  hasConfirmed: boolean
  /** D238：是否已完成概念级 AI 整合；raw* 是本轮合并后的建议池统计。 */
  hasIntegration?: boolean
  integrationStatus?: string
  integratedTerms?: number
  rawTermCount?: number
  rawBatchCount?: number
}

/** D238：章节/课程 AI 整合结果。 */
export interface MaterialsIntegrationResult {
  ok?: boolean; scope?: 'chapter' | 'course'; chap?: string
  error?: string; detail?: string; errorType?: string
  term_count?: number; raw_term_count?: number; candidate_term_count?: number
  batch_count?: number; chapters?: string[]
  provider?: string; model?: string
  knowledge?: Array<Record<string, any>>
  logic?: Array<Record<string, any>>
  diagnostics?: Record<string, any>
}

/** D238：课程知识点集合候选/确认状态。 */
export interface CourseKnowledgeSummary {
  ok?: boolean; error?: string
  hasCandidate?: boolean; hasConfirmed?: boolean
  termCount?: number; rawTermCount?: number; candidateTermCount?: number
  chapters?: string[]; generatedAt?: string; confirmedAt?: string
  provider?: string; model?: string
  preview?: string
  knowledge?: Array<Record<string, any>>
  logic?: Array<Record<string, any>>
}

export async function fetchMaterialsList(
  engineAddr: string, token: string | undefined,
): Promise<{ ok?: boolean; root?: string; chaps?: MaterialsChap[]; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  return (await getJson2(engineUrlWithToken(base, '/materials/list', token))) as any
}

export async function fetchMaterialsKnowledge(
  engineAddr: string, token: string | undefined, chap: string,
): Promise<{ ok?: boolean; chap?: string; terms?: string[]; markdown?: string
             /** D138：`{主题: [术语...]}`（两层分类；无主题时为 {"其他": [...]}） */
             topics?: Record<string, string[]>
             hasAiSuggest?: boolean; hasIntegration?: boolean
             integrationStatus?: string; integratedTerms?: number
             rawTermCount?: number; rawBatchCount?: number
             error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const qs = new URLSearchParams({ chap })
  return (await getJson2(engineUrlWithToken(
    base, `/materials/knowledge?${qs.toString()}`, token))) as any
}

/** D135：把回收站里的文件移回 `_source/`（L2，需教师确认）。 */
export async function restoreMaterialsFile(
  engineAddr: string, token: string | undefined, chap: string, file: string,
  confirm: string,
): Promise<{ ok?: boolean; error?: string; to?: string }> {
  return runAtopiaTool(engineAddr, token,
                       { tool: 'materials.restore', args: { chap, file }, confirm }) as any
}

/* ========== D164：Atopia 工作区（上传/解析）+ 复制到课堂资料 ========== */

export interface AtopiaWorkFile {
  file: string; name: string; dir: string; bytes: number; mtime: string
}

export async function fetchAtopiaWork(
  base: string, token: string | undefined, feature = '', parsed = '',
): Promise<{ ok?: boolean; features?: string[]; files?: AtopiaWorkFile[]
             text?: { text?: string; files?: string[]; truncated?: boolean }
             parsed?: any; error?: string }> {
  const qs = new URLSearchParams()
  if (feature) qs.set('feature', feature)
  if (parsed) qs.set('parsed', parsed)
  const q = qs.toString()
  return (await getJson2(engineUrlWithToken(
    normalizeEngineAddr(base), `/atopia/work${q ? '?' + q : ''}`, token))) as any
}

export async function uploadAtopiaWork(
  base: string, token: string | undefined, feature: string,
  items: { name: string; data_b64: string }[],
): Promise<{ ok?: boolean; saved?: any[]; skipped?: any[]; files?: AtopiaWorkFile[]
             error?: string }> {
  const res = await fetch(engineUrlWithToken(normalizeEngineAddr(base),
                                             '/atopia/work/upload', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ feature, items }),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/* ---------------- D168-B4：Atopia 一键解析 ---------------- */

export interface AtopiaExtractFile {
  file: string
  kind: string
  chars: number
  text_file: string
  images: string[]
  engine?: string
  slides?: number | null
}

/** POST /atopia/work/extract：工步 0 —— 抽取（确定性、**免费**、不调模型）。 */
export async function extractAtopiaWork(
  engineAddr: string, token: string | undefined,
  payload: { feature: string; force?: boolean },
): Promise<{ ok?: boolean; files?: AtopiaExtractFile[]; errors?: Array<{ file: string; error: string }>
  chars?: number; needVision?: AtopiaExtractFile[]; dir?: string; error?: string }> {
  const res = await fetch(engineUrlWithToken(
    normalizeEngineAddr(engineAddr), '/atopia/work/extract', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** POST /atopia/work/parse：工步 1 —— 用 atopia-task 模板做 AI 结构化（**会花钱**）。
 *  产物只落 `atopia/work/<特征名>/_parsed/`，进课堂资料仍需教师确认。 */
export async function parseAtopiaWork(
  engineAddr: string, token: string | undefined,
  payload: { feature: string; taskId?: string; model?: string; extraContext?: string },
): Promise<{ ok?: boolean; taskId?: string; taskName?: string; primaryKey?: string
  count?: number; file?: string; chars?: number; vision?: boolean; truncated?: boolean
  data?: any; error?: string }> {
  const res = await fetch(engineUrlWithToken(
    normalizeEngineAddr(engineAddr), '/atopia/work/parse', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** 把 Atopia 解析产物复制进课堂资料（**必须**教师确认）。 */
export async function copyFromAtopia(
  base: string, token: string | undefined,
  payload: { feature: string; file: string; confirm: string },
): Promise<{ ok?: boolean; error?: string; terms?: number; json?: string; md?: string }> {
  const res = await fetch(engineUrlWithToken(normalizeEngineAddr(base),
                                             '/materials/copy-from-atopia', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/* ========== D162：从引擎重载题库（含 AI 标注的 related） ========== */

export async function fetchKbFull(
  base: string, token: string | undefined,
): Promise<{ ok?: boolean; kb?: Record<string, Record<string, any[]>>; error?: string }> {
  return (await getJson2(engineUrlWithToken(
    normalizeEngineAddr(base), '/kb/full', token))) as any
}

/* ========== D153：教师报告多选（班级 × 作业包 × tag） ========== */

export async function fetchTeacherReportMulti(
  base: string, token: string | undefined,
  opts: { classDirs: string[]; packIds: string[]; tags?: string[] },
): Promise<{ ok?: boolean; stat?: TeacherReportStat; markdown?: string
             sources?: string[]; records?: number; error?: string; hint?: string }> {
  const qs = new URLSearchParams({
    classDirs: opts.classDirs.join(','), packIds: opts.packIds.join(','),
  })
  if (opts.tags?.length) qs.set('tags', opts.tags.join(','))
  return (await getJson2(engineUrlWithToken(
    normalizeEngineAddr(base), `/grade/teacher-report-multi?${qs.toString()}`, token))) as any
}

/** 列出 workspace 里所有班级目录及其有评阅结果的作业包（供多选）。 */
export async function fetchWorkspaceClasses(
  base: string, token: string | undefined,
): Promise<{ ok?: boolean
             classes?: Array<{ classDir: string; name: string; packs: string[] }>
             error?: string }> {
  return (await getJson2(engineUrlWithToken(
    normalizeEngineAddr(base), '/workspace/classes', token))) as any
}

/* ========== D151：提示词模板（多类别） ========== */

export const PROMPT_CATEGORIES = [
  'ai-solve', 'transcribe', 'evaluate', 'solve', 'rubric', 'termnorm',
] as const
export type PromptCategory = (typeof PROMPT_CATEGORIES)[number]

export const PROMPT_CATEGORY_LABELS: Record<PromptCategory, string> = {
  'ai-solve': 'AI 作答要求（附加片段）',
  transcribe: '转录 system prompt',
  evaluate: '批阅 system prompt',
  solve: 'AI 作答 system prompt',
  rubric: '评阅要点 system prompt',
  termnorm: '术语归一 system prompt',
}

export async function fetchPromptTemplatesByCategory(
  base: string, token: string | undefined, category: string,
): Promise<{ ok?: boolean; category?: string; items?: PromptTemplate[]
             default?: string; categories?: string[]; error?: string }> {
  const qs = new URLSearchParams({ category })
  return (await getJson2(engineUrlWithToken(
    normalizeEngineAddr(base), `/prompts/templates?${qs.toString()}`, token))) as any
}

export async function postPromptTemplateCategory(
  base: string, token: string | undefined,
  payload: { category: string; action?: 'save' | 'delete' | 'default'; id: string
             name?: string; text?: string; makeDefault?: boolean },
): Promise<{ ok?: boolean; error?: string; items?: PromptTemplate[] }> {
  return postCliJson(engineUrlWithToken(normalizeEngineAddr(base),
                                        '/prompts/save', token), payload)
}

/* ========== D149：AI 批阅成绩作为成绩源 ========== */

export interface GradingPack {
  packId: string; name: string; graded: number; at: string
}

/** 列出该班级**有评阅结果**的作业包（每次作业 = 一列成绩）。 */
export async function fetchGradingPacks(
  base: string, token: string | undefined, classDir: string,
): Promise<{ ok?: boolean; packs?: GradingPack[]; error?: string }> {
  const qs = new URLSearchParams({ classDir })
  return (await getJson2(engineUrlWithToken(
    normalizeEngineAddr(base), `/roster/grading-packs?${qs.toString()}`, token))) as any
}

/** 某作业包的批阅成绩（未批阅/未提交 → 0 分，带 submitted/graded 标记）。 */
export async function fetchGradingScores(
  base: string, token: string | undefined,
  classDir: string, packId: string, students: string[] = [],
): Promise<{ ok?: boolean; rows?: Array<{ name: string; score: number; submitted: boolean
                                          graded: boolean }>
             graded?: number; zeroFilled?: number; error?: string }> {
  const qs = new URLSearchParams({ classDir, packId })
  if (students.length) qs.set('students', students.join(','))
  return (await getJson2(engineUrlWithToken(
    normalizeEngineAddr(base), `/roster/grading-scores?${qs.toString()}`, token))) as any
}

/* ========== D148：知识点（标注 / 词表 / 要点生成） ========== */

export interface KnowledgeTerm {
  term: string; source?: string; aliases?: string[]; chapter?: string
  topic?: string; count?: number
}

async function postCliJson(
  url: string, payload: Record<string, any>,
): Promise<any> {
  const res = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** AI 为题目打知识点标签（dryRun=只预览；apply 会写题库，需教师确认）。 */
export async function tagKnowledge(
  base: string, token: string | undefined,
  payload: { kb?: string[]; chap?: string[]; ids?: string[]; force?: boolean
             dryRun?: boolean; model?: string },
): Promise<{ ok?: boolean; error?: string; updates?: any[]; failed?: any[] }> {
  return postCliJson(engineUrlWithToken(normalizeEngineAddr(base), '/knowledge/tag', token),
                     payload)
}

/** 读取受控知识点词表。 */
export async function fetchKnowledgeVocab(
  base: string, token: string | undefined,
): Promise<{ ok?: boolean; terms?: KnowledgeTerm[]; error?: string }> {
  return (await getJson2(engineUrlWithToken(
    normalizeEngineAddr(base), '/knowledge/vocab', token))) as any
}

/** 批量生成 AI 评阅要点（apply=false 只预览）。 */
export async function generateRubricBatch(
  base: string, token: string | undefined,
  payload: { kind: string; chap?: string; ids?: string[]; force?: boolean; apply?: boolean },
): Promise<{ ok?: boolean; error?: string; written?: any[]; failed?: any[]
             preview?: any[]; skipped?: boolean; reason?: string; howTo?: string[] }> {
  return postCliJson(engineUrlWithToken(normalizeEngineAddr(base),
                                        '/knowledge/rubric-batch', token), payload)
}

/* ========== D135：跨作业知识点趋势（只给教师） ========== */

export interface TrendPoint {
  packId: string; name: string; at: string; students: number; rate: number
}
export interface TrendRecurring {
  term: string; packs: number; trail: TrendPoint[]
  firstAt: string; lastAt: string; peakStudents: number
  improving: boolean; persisting: boolean
}
export interface TrendStat {
  ok?: boolean; classDir?: string
  sequence?: { packId: string; name: string; at: string; students: number }[]
  recurring?: TrendRecurring[]
  oneOff?: { term: string; packs: string[]; students: number }[]
  summary?: { packs: number; terms: number; recurring: number; persisting: number }
}

export async function fetchKnowledgeTrend(
  engineAddr: string, token: string | undefined, classDir: string, minRecur = 2,
): Promise<{ ok?: boolean; stat?: TrendStat; markdown?: string; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const qs = new URLSearchParams({ classDir, minRecur: String(minRecur) })
  return (await getJson2(engineUrlWithToken(
    base, `/grade/trend?${qs.toString()}`, token))) as any
}

/* ========== D134：课堂资料上传 / 文件管理 ========== */

export interface MaterialsFile {
  file: string
  name: string
  dir: string
  bytes: number
  mtime: string
  kind: string
  sha256?: string
  /** D228：该原件是否已有索引/抽取结果（AI 建议知识点前至少要有抽取） */
  indexed?: boolean
  extracted?: boolean
  extractMode?: string
  extractChars?: number
  extractImages?: number
  extractedAt?: string
  /** D230：图片型资料的独立转写状态 */
  transcribed?: boolean
  transcriptChars?: number
  transcriptPages?: number
  transcriptPagesTotal?: number
  transcriptEngine?: string
  transcriptFailedPages?: number[]
  error?: string
}

/** 允许上传的扩展名（与引擎 `materials.UPLOAD_EXTS` 保持一致）。 */
export const MATERIALS_UPLOAD_EXTS = [
  '.pptx', '.ppt', '.pdf', '.docx', '.doc', '.png', '.jpg', '.jpeg', '.md', '.txt', '.markdown',
]

export async function fetchMaterialsFiles(
  engineAddr: string, token: string | undefined, chap: string, includeTrash = false,
): Promise<{ ok?: boolean; chap?: string; count?: number; files?: MaterialsFile[]
             error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const qs = new URLSearchParams({ chap })
  if (includeTrash) qs.set('trash', '1')
  return (await getJson2(engineUrlWithToken(
    base, `/materials/files?${qs.toString()}`, token))) as any
}

/** D229：单文件抽取详情（元数据 + 文本预览 + 图片清单）。 */
export interface MaterialsExtractInfo {
  ok?: boolean; chap?: string; file?: string; indexed?: boolean; exists?: boolean
  kind?: string; bytes?: number; mtime?: string; sha256?: string
  engine?: string; chars?: number; slides?: number; pages?: number
  imageCount?: number; textFile?: string; textPreview?: string
  textTruncated?: boolean; textCharsTotal?: number
  transcript?: {
    engine?: string; chars?: number; pages?: number; pagesTotal?: number
    failedPages?: number[]; generatedAt?: string; provider?: string
    model?: string; textFile?: string
  }
  transcriptPreview?: string; transcriptTruncated?: boolean
  images?: Array<{ name: string; exists: boolean }>
  error?: string
}

export async function fetchMaterialsExtractInfo(
  engineAddr: string, token: string | undefined, chap: string, file: string,
): Promise<MaterialsExtractInfo> {
  const base = normalizeEngineAddr(engineAddr)
  const qs = new URLSearchParams({ chap, file })
  return (await getJson2(engineUrlWithToken(
    base, `/materials/extract-info?${qs.toString()}`, token))) as MaterialsExtractInfo
}

/** D232：查看当前 AI 视觉转写提示词（只读）。 */
export interface MaterialsTranscribePrompt {
  ok?: boolean; file?: string; pageNumbers?: number[]
  systemPrompt?: string; userPrompt?: string; note?: string; error?: string
}

export async function fetchMaterialsTranscribePrompt(
  engineAddr: string, token: string | undefined, file = '', pages = '1-4',
): Promise<MaterialsTranscribePrompt> {
  const base = normalizeEngineAddr(engineAddr)
  const qs = new URLSearchParams()
  if (file) qs.set('file', file)
  if (pages) qs.set('pages', pages)
  return (await getJson2(engineUrlWithToken(
    base, `/materials/transcribe-prompt?${qs.toString()}`, token))) as MaterialsTranscribePrompt
}

/** D229：识别前诊断（不调模型）——provider/model/host/key + 选中文件抽取情况。 */
export interface MaterialsSuggestDiagnostics {
  ok?: boolean; chap?: string; error?: string
  llm?: {
    ok?: boolean; requestedProvider?: string; requestedModel?: string
    stage?: string; provider?: string; model?: string; baseHost?: string
    basePath?: string; type?: string; hasKey?: boolean
    headerNames?: string[]; hasSessionHeader?: boolean; userAgent?: string
    warnings?: string[]; error?: string
  }
  source?: {
    ok?: boolean; selectedFiles?: string[]; selectedCount?: number
    missingPhysical?: string[]; missingIndexed?: string[]; textFiles?: string[]
    transcriptFiles?: string[]
    chars?: number; imageCount?: number; mode?: string
    basis?: 'transcript' | 'text_layer' | 'vision' | 'none'
    needsTranscription?: boolean; warnings?: string[]
  }
}

export async function fetchMaterialsSuggestDiagnostics(
  engineAddr: string, token: string | undefined, chap: string,
  provider = '', model = '', files: string[] = [],
): Promise<MaterialsSuggestDiagnostics> {
  const base = normalizeEngineAddr(engineAddr)
  const qs = new URLSearchParams({ chap })
  if (provider) qs.set('provider', provider)
  if (model) qs.set('model', model)
  for (const f of files) qs.append('file', f)
  return (await getJson2(engineUrlWithToken(
    base, `/materials/suggest-diagnostics?${qs.toString()}`, token))) as MaterialsSuggestDiagnostics
}

/** 上传附件到 `materials/<chap>/_source/`（引擎侧同名不覆盖，自动 -2）。 */
export async function uploadMaterialsFiles(
  engineAddr: string, token: string | undefined, chap: string,
  items: { name: string; data_b64: string }[],
  /** D155：资料类型（plan/ppt/textbook/other）→ `_source/<类型>/` */
  kind = '',
): Promise<{ ok?: boolean; saved?: any[]; skipped?: any[]; files?: MaterialsFile[]
             error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/materials/upload', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chap, items, kind }),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** D163：新建一个「特征名」资料目录（26C1 等）。 */
export async function createMaterialsChap(
  engineAddr: string, token: string | undefined, chap: string,
): Promise<{ ok?: boolean; chap?: string; path?: string; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/materials/create', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chap }),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** D137：抽取某章资料（无 LLM 成本）。
 *  D228：`files` 非空时只抽选中文件；未选中的旧索引保持不动。 */
export async function extractMaterials(
  engineAddr: string, token: string | undefined, chap: string,
  force = false, files: string[] = [],
): Promise<{ ok?: boolean; error?: string; chap?: string
             selected_files?: number; skipped_unchanged?: string[]
             skipped_unselected?: string[]
             errors?: Array<{ file?: string; error?: string }> }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/materials/extract', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chap, force, files }),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** D137：AI 抽取知识点建议（**会花模型钱**；只写 .ai.json，不生效）。
 *  D228：provider 下拉框真正生效；files 可控只识别选中文件。 */
export async function suggestMaterials(
  engineAddr: string, token: string | undefined, chap: string, model = '',
  provider = '', files: string[] = [],
): Promise<{ ok?: boolean; error?: string; detail?: string; errorType?: string
             httpStatus?: number; rawResponse?: string
             chap?: string; term_count?: number; knowledge?: any[]
             batch_count?: number; raw_term_count?: number; merged_term_count?: number
             replacedBatch?: boolean
             provider?: string; model?: string
             diagnostics?: MaterialsSuggestDiagnostics & { request?: Record<string, unknown> }
             source?: { files?: number; fileNames?: string[]; mode?: string
                        basis?: string; transcriptFiles?: string[]
                        chars?: number; truncated?: boolean } }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/materials/suggest', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chap, model, provider, files }),
  })
  const rawText = await res.text().catch(() => '')
  let o: any = {}
  try { o = rawText ? JSON.parse(rawText) : {} } catch { o = {} }
  if (!res.ok && !o?.error) {
    // 引擎/反向代理返回非 JSON 时，绝不只显示“知识点识别失败”：
    // 把 HTTP 状态和响应原文带回前端，便于定位网关、鉴权或服务异常。
    return {
      ok: false,
      error: `知识点识别请求失败（HTTP ${res.status}）`,
      detail: rawText.slice(0, 4000) || `HTTP ${res.status}，响应体为空`,
      errorType: 'HTTPError',
      httpStatus: res.status,
      rawResponse: rawText.slice(0, 4000),
    }
  }
  if (o && typeof o === 'object' && !o.httpStatus) o.httpStatus = res.status
  return o
}

/** D230：图片型资料转写（本地 OCR / 多模态），返回逐文件转写结果。 */
export async function transcribeMaterials(
  engineAddr: string, token: string | undefined, chap: string,
  files: string[], opts: {
    engine?: 'auto' | 'local' | 'vision'; provider?: string; model?: string
    force?: boolean; pagesPerCall?: number; maxPages?: number
  } = {},
): Promise<{
  ok?: boolean; chap?: string; transcribed?: number; skipped?: number
  warning?: string; error?: string; detail?: string
  files?: Array<{ file?: string; ok?: boolean; skipped?: boolean; chars?: number
    pages?: number; pages_total?: number; failedPages?: number[]
    engine?: string; reason?: string; error?: string; transcript?: string }>
  errors?: Array<{ file?: string; error?: string }>
  diagnostics?: MaterialsSuggestDiagnostics
}> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/materials/transcribe', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chap, files, engine: opts.engine || 'auto',
      provider: opts.provider || '', model: opts.model || '',
      force: !!opts.force,
      pagesPerCall: opts.pagesPerCall || 4,
      maxPages: opts.maxPages || 60,
    }),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** D137：待确认 AI 建议的全文预览（确认弹窗用）。 */
export async function fetchMaterialsSuggestPreview(
  engineAddr: string, token: string | undefined, chap: string,
): Promise<{ ok?: boolean; error?: string; hasAiSuggest?: boolean; hasConfirmed?: boolean
             usedIntegration?: boolean; preview?: string; terms?: string[] }> {
  const base = normalizeEngineAddr(engineAddr)
  const qs = new URLSearchParams({ chap })
  return (await getJson2(engineUrlWithToken(
    base, `/materials/suggest-preview?${qs.toString()}`, token))) as any
}

/** D137：把 AI 建议固化为**生效**清单（必须传 confirm=教师确认来源）。 */
export async function confirmMaterials(
  engineAddr: string, token: string | undefined, chap: string,
  opts: { confirm: string; force?: boolean },
): Promise<{ ok?: boolean; error?: string; chap?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/materials/confirm', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chap, confirm: opts.confirm, force: !!opts.force }),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** D238：AI 概念级整合/去重（章级或全课程；只写候选，不自动生效）。 */
export async function integrateMaterials(
  engineAddr: string, token: string | undefined,
  opts: { scope: 'chapter' | 'course'; chap?: string; provider?: string; model?: string },
): Promise<MaterialsIntegrationResult> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/materials/integrate', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      scope: opts.scope, chap: opts.chap || '',
      provider: opts.provider || '', model: opts.model || '',
    }),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** D238：课程知识点集合候选预览/确认状态。 */
export async function fetchCourseKnowledge(
  engineAddr: string, token: string | undefined, preview = true,
): Promise<CourseKnowledgeSummary> {
  const base = normalizeEngineAddr(engineAddr)
  return (await getJson2(engineUrlWithToken(
    base, `/materials/course-knowledge?preview=${preview ? '1' : '0'}`, token))) as any
}

/** D238：教师确认课程知识点集合（冻结 md/json + 同步受控词表）。 */
export async function confirmCourseKnowledge(
  engineAddr: string, token: string | undefined,
  opts: { confirm: string; force?: boolean },
): Promise<{ ok?: boolean; error?: string; terms?: number
             vocab?: Record<string, any>; json?: string; confirmedAt?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/materials/course-confirm', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: opts.confirm, force: !!opts.force }),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** 把文件移入 `_source/_trash/`（不真删）。经 Atopia 工具执行 → 需教师确认。 */
export async function removeMaterialsFile(
  engineAddr: string, token: string | undefined, chap: string, file: string,
  confirm: string,
): Promise<{ ok?: boolean; error?: string; moved?: string; to?: string }> {
  return runAtopiaTool(engineAddr, token,
                       { tool: 'materials.remove', args: { chap, file }, confirm }) as any
}

/* ========== D132：Atopia（工具白名单 / 执行 / 审计） ========== */

export interface AtopiaTool {
  name: string
  level: 'L0' | 'L1' | 'L2' | 'L3'
  levelLabel: string
  summary: string
  argv: string[]
  allowedArgs: Record<string, string>
}

export async function fetchAtopiaTools(
  engineAddr: string, token: string | undefined,
): Promise<{ ok?: boolean; levels?: Record<string, string>; tools?: AtopiaTool[]
             limits?: Record<string, number>; hardCaps?: Record<string, number>
             extensions?: string; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  return (await getJson2(engineUrlWithToken(base, '/atopia/tools', token))) as any
}

export async function runAtopiaTool(
  engineAddr: string, token: string | undefined,
  payload: { tool: string; args?: Record<string, any>; confirm?: string; session?: string },
): Promise<{ ok?: boolean; error?: string; denied?: boolean; limited?: boolean
             status?: string; level?: string; exit?: number; ms?: number
             stdout?: string; stderr?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/atopia/run', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** D140：Atopia 对话（多轮 + 工具；全部经同一 Gate）。 */
export interface AtopiaStep {
  turn?: number; action?: string; tool?: string; args?: Record<string, any>
  ok?: boolean; status?: string; exit?: number; ms?: number
  out?: string; err?: string; denied?: boolean; reason?: string
}
export interface AtopiaAskResult {
  ok?: boolean; answer?: string; error?: string; steps?: AtopiaStep[]
  protocol?: string; degraded?: boolean; degradedReason?: string
  sessionId?: string
  /** L2 工具待教师确认（前端弹窗后带 confirmed=true 重发） */
  pendingConfirm?: { tool?: string; args?: Record<string, any>; reason?: string } | null
}

export async function askAtopia(
  engineAddr: string, token: string | undefined,
  payload: { task: string; sessionId?: string; confirmed?: boolean; confirmedBy?: string
             protocol?: 'native' | 'json'; maxTurns?: number; model?: string
             /** D146：指定 provider（空=沿用评阅段配置） */
             provider?: string
             /** D147：教师**确认的具体是哪个工具+参数**（后端只放行与之一致的调用） */
             confirmedTool?: string; confirmedArgs?: Record<string, any> },
): Promise<AtopiaAskResult> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/atopia/ask', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

/** D140：列出 Atopia 会话 / 回看某个会话。 */
export async function fetchAtopiaSessions(
  engineAddr: string, token: string | undefined, id = '',
): Promise<{ ok?: boolean; sessions?: { id: string; turns: number; mtime: string }[]
             records?: any[]; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  const qs = id ? `?id=${encodeURIComponent(id)}` : ''
  return (await getJson2(engineUrlWithToken(base, `/atopia/sessions${qs}`, token))) as any
}

/** D137：调整 Atopia 护栏（受硬顶约束；超限由引擎拒绝并返回原因）。 */
export async function postAtopiaLimits(
  engineAddr: string, token: string | undefined, limits: Record<string, number>,
): Promise<{ ok?: boolean; error?: string; limits?: Record<string, number>
             hardCaps?: Record<string, number> }> {
  const base = normalizeEngineAddr(engineAddr)
  const res = await fetch(engineUrlWithToken(base, '/atopia/limits', token), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ limits }),
  })
  const o = (await res.json().catch(() => ({}))) as any
  if (!res.ok && !o?.error) throw new Error(`HTTP ${res.status}`)
  return o
}

export async function fetchAtopiaJournal(
  engineAddr: string, token: string | undefined, limit = 100,
): Promise<{ ok?: boolean; records?: any[]; error?: string }> {
  const base = normalizeEngineAddr(engineAddr)
  return (await getJson2(engineUrlWithToken(
    base, `/atopia/journal?limit=${limit}`, token))) as any
}
