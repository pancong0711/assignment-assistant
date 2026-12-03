<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import type { XxtTargetsDiff, XxtWork, XxtWorksCourse } from '../lib/engineClient'
import {
  clearXxtRuns, clearXxtTargetsHistory, deleteXxtRun, fetchXxtLoginJob,
  fetchXxtFreshness, fetchXxtReviewIndex, fetchXxtReviewProbeLatest, fetchXxtReviewStudents,
  fetchXxtReviewWork, fetchXxtRun, fetchXxtRuns, fetchXxtStatus, fetchXxtStorage, fetchXxtTargets,
  fetchXxtWorks, importXxtRun, pruneXxtReview, pruneXxtRuns, startXxtDiscover,
  startXxtDiscoverWorks, startXxtExtract, startXxtExtractTargets, startXxtLogin,
  fetchXxtLoginState, cancelXxtJob,
  deleteXxtReviewWork, purgeXxtReviewWork, startXxtReviewDownload, startXxtReviewProbe,
  xxtReviewFileUrl, deleteXxtGradeDraft, fetchXxtGradeDrafts, saveXxtGradeDraft,
  startXxtGradeUpload, extractJobError,
} from '../lib/engineClient'
import type { XxtReviewImageWork, XxtReviewManifestStudent, XxtReviewProbe,
  XxtReviewStudent, XxtStorageStats } from '../lib/engineClient'
import { useSettingsStore } from '../stores/settings'
import { useXxtJobsStore } from '../stores/xxtJobs'
import { useXxtRunStore } from '../stores/xxtRun'
import ProcessStreamView from '../components/ProcessStreamView.vue'

/* 学习通 tab（D63 T7/T8 实装，docs/16 §20）：
 * - 登录卡：QR 框（/xxt/qr）↔ 头像（verdict=alive 时 data-URL）；
 * - 列表：/xxt/runs 最新 run 的 全 course 分组列表，组头 sticky、每列表独立滚动；
 * - 行操作：置顶(≤10 可调)/移出/刷新/从学习通恢复（恢复=仅回放最近 run JSON，零网络）。
 * 写操作：D77 起发公告白名单开放；D84 起批阅回传开放（CLI 默认 dry-run，白名单限制）。 */

const settings = useSettingsStore()
const xxtJobs = useXxtJobsStore()
const xxtRun = useXxtRunStore()
const engUrl = computed(() => settings.engineUrl)
const tok = computed(() => settings.engineToken)

/* ---------- 登录卡 ---------- */
const verdict = ref<'alive' | 'dead' | 'unknown' | string>('unknown')
const avatar = ref<string | null>(null)
const qrcode = ref<string>('')
const qrLoading = ref(false)
const loginHint = ref('')
const statusReasons = ref<string[]>([])
const loginRedirect = ref(false)
const webSessionSuspect = ref(false)
const reloginAt = ref<number>(Number(localStorage.getItem('xxt-relogin-at') || 0) || 0)

let loginTimer: number | undefined
let loginSeq = 0
let loginJobId = ''
let loginStartedAlive = false
let qrReady = false
let qrStartedAt = 0
let loginJobCheckedAt = 0
/* D190：登录成功后头像本轮只取一次。
 * - 旧问题：每次轮询 /xxt/status 都会触发引擎抓头像（新开浏览器 25s），
 *   刷新极慢且可能被旧头像缓存顶住 → 扫码成功后仍显示头像/不刷新；
 * - 现在：本轮登录首次拿到 alive 就停掉轮询（finishLoginSuccess），
 *   头像另起一次独立刷新（refreshAvatarAfterLogin），不阻塞登录状态展示。 */
let avatarRefreshedAt = 0
const AVATAR_REFRESH_GAP_MS = 30000
/* D191：本页是否接管了一个“引擎里已在跑”的扫码任务（409 不是失败）。 */
let attachedToRunningJob = false
/* D191：只读状态是否已明确“没有在等扫码”（二维码是上一轮残留）→ 不再显示等待扫码。 */
const qrStale = ref(false)
/* D192：任务在跑但迟迟出不来二维码 / 任务已超时 → 提供「强制重新出码」。 */
const qrBlocked = ref(false)
let extractTimer: number | undefined

/** D188：错误/原因里只脱敏展示，绝不把 cookie/token/ticket 值带到界面。 */
function maskSensitive(text: string): string {
  return String(text || '')
    .replace(/((?:token|cookie|pwd|passwd|password|ticket|_uid|uid)\s*[=:]\s*)[^\s,;，；]+/gi, '$1***')
    .replace(/[?&](?:token|cookie|pwd|passwd|password|ticket|_uid|uid)=[^&\s]+/gi, '')
    .replace(/(https?:\/\/[^\s，。；)]+)\?[^\s，。；)]*/gi, '$1')
}
const safeReasons = computed(() => statusReasons.value.map(maskSensitive).filter(Boolean))
const reasonsHitLogin = computed(() =>
  statusReasons.value.some(r =>
    /passport|login|redirect|session|cookie|登录|会话|失效|no_storage|password/i.test(String(r || ''))))
const sessionInvalid = computed(() =>
  verdict.value === 'dead' || reasonsHitLogin.value)
/** D190：扫码流程进行中（含“二维码生成中”与“已出码等待扫码”）。 */
const loginFlowActive = computed(() => qrLoading.value || qrcode.value !== '')
/** D188：体检可能 alive（个人空间可开），但最近一次发现/提取已被跳回登录页。 */
const redirectSuspect = computed(() =>
  !sessionInvalid.value && (loginRedirect.value || webSessionSuspect.value))

/* D189：扫码登录阶段 → 教师可读原因（引擎 /xxt/login/state 的 stage/error）。 */
const LOGIN_STAGE_HINT: Record<string, string> = {
  starting: '正在启动浏览器…',
  waiting_scan: '已生成二维码，等待手机扫码（扫码后请勿关闭页面）',
  failed: '二维码/浏览器阶段失败',
  timeout: '等待扫码超时（二维码可能已过期）',
  logged_in: '已登录',
}
function describeLoginState(st: { stage?: string; error?: string; urlHost?: string } | null): string {
  if (!st) return ''
  const stage = String(st.stage || '')
  const head = LOGIN_STAGE_HINT[stage] || (stage ? `阶段：${stage}` : '')
  const err = maskSensitive(String(st.error || ''))
  const host = maskSensitive(String(st.urlHost || ''))
  const parts = [head, err ? `原因：${err}` : '', host ? `当前页：${host}` : '']
  return parts.filter(Boolean).join('；')
}

function stopLoginPolling() {
  if (loginTimer !== undefined) {
    window.clearTimeout(loginTimer)
    loginTimer = undefined
  }
}

function finishLoginSuccess(hint: string) {
  qrcode.value = ''
  qrReady = false
  qrLoading.value = false
  stopLoginPolling()
  loginRedirect.value = false
  webSessionSuspect.value = false
  reloginAt.value = Math.floor(Date.now() / 1000)
  try { localStorage.setItem('xxt-relogin-at', String(reloginAt.value)) } catch { /* noop */ }
  loginHint.value = hint
  // D190：头像属于“登录成功之后”的装饰信息；旧头像（上一次会话）立即清掉，
  // 避免扫码成功后仍显示旧头像让人误以为没生效。新头像异步取，不阻塞收尾。
  avatar.value = null
  void refreshAvatarAfterLogin()
}

/** D190：登录成功后单独刷一次头像（只读；失败不影响登录状态文案）。 */
async function refreshAvatarAfterLogin() {
  avatarRefreshedAt = Date.now()
  try {
    const r = await fetchXxtStatus(engUrl.value, tok.value)
    if (r.verdict === 'alive' && r.avatar_dataurl) avatar.value = r.avatar_dataurl
  } catch { /* 头像取不到只留 🎓 占位，不报错 */ }
}

/** D190：已登录且还没有头像时，最多每 30s 轻量补取一次（不重复抓 QR/轮询）。 */
async function ensureAvatarLoaded() {
  if (verdict.value !== 'alive' || avatar.value || qrReady) return
  if (Date.now() - avatarRefreshedAt < AVATAR_REFRESH_GAP_MS) return
  await refreshAvatarAfterLogin()
}

async function refreshStatus() {
  try {
    const r = await fetchXxtStatus(engUrl.value, tok.value)
    verdict.value = r.verdict
    // D190：头像只在登录成功收尾时取（refreshAvatarAfterLogin）。
    // 轮询期间若还没头像，这里接住引擎刚返回的即可；已有头像不要被 null 清掉。
    if (r.avatar_dataurl) avatar.value = r.avatar_dataurl
    if (r.verdict !== 'alive') avatar.value = null
    statusReasons.value = r.info?.reasons || []
    const redirectTs = Number(r.login_redirect_ts || 0)
    // 本次重新扫码成功之后的旧跳转记录不再提示（跨页面刷新也保留判断）。
    // D191：登录成功后引擎已把该记录翻成 loginRedirect=false；否则用 loginCompletedTs
    // （最近一次扫码登录成功时间）兜底——比它更早的“被跳登录页”记录一律不再提示，
    // 避免登录成功后红字一直挂着、让人以为还要再扫一次。
    const loginOkTs = Number(r.login_completed_ts || 0)
    const staleRedirect = (redirectTs > 0) && (
      (reloginAt.value > 0 && redirectTs <= reloginAt.value)
      || (loginOkTs > 0 && redirectTs <= loginOkTs))
    loginRedirect.value = r.login_redirect === true && !staleRedirect
    if (r.verdict === 'alive') {
      // D190：扫码任务进行中不要用“已登录”顶掉“二维码已就绪”——
      // 教师看到的提示必须是当前扫码阶段，否则会以为扫完了、实际还在等码。
      if (!qrReady && !qrLoading) {
        loginHint.value = `已登录（体检 ${r.info?.checked_at || ''}；storage 已回写续期）`
      }
    } else if (r.verdict === 'dead') {
      loginHint.value = `会话失效${safeReasons.value.join('，')}——请点「🔁 重新扫码登录」`
    } else {
      const why = safeReasons.value.join('，')
      loginHint.value = why.includes('playwright')
        ? '引擎缺 playwright——请到「设置中心 → Playwright（学习通提取）」一键联网安装'
        : '引擎未记录会话（未扫码登录），可点上方「扫码登录」'
    }
  } catch {
    verdict.value = 'unknown'
    statusReasons.value = []
    loginRedirect.value = false
    loginHint.value = '引擎未在线（设置中心可改 engine 地址）'
  }
}

function buildQrUrl(): string {
  const base = engUrl.value.replace(/\/+$/, '') || ''
  const u = new URL('/xxt/qr', base + '/')
  if (tok.value) u.searchParams.set('token', tok.value)
  u.searchParams.set('t', String(Date.now()))
  return u.toString()
}

/** 预加载探针：只有 engine 真正返回可解码的 QR 才把 URL 交给 <img>，避免破图。 */
function probeQr(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const im = new Image()
    im.onload = () => resolve(true)
    im.onerror = () => resolve(false)
    im.src = url
  })
}

/** 启动扫码。
 *
 * `replace=true`（教师点「重新扫码登录」/强制重新出码）：要求引擎取消正在跑的旧任务再出新码。
 * `replace=false`（普通「扫码登录」）：若已有任务在跑则接管它，避免扫到上一张票据。
 */
async function startScan(opts?: { replace?: boolean }) {
  const replace = opts?.replace === true
  const run = ++loginSeq
  stopLoginPolling()
  qrcode.value = ''
  qrReady = false
  qrLoading.value = true
  qrStartedAt = Date.now()
  loginJobCheckedAt = 0
  loginJobId = ''
  loginStartedAlive = verdict.value === 'alive'
  // D190：发起的这一刻起旧会话/旧头像都不再可信；头像位必须立刻让给二维码，
  // 否则“已生成二维码”提示下仍显示上一次登录的头像，教师找不到码可扫。
  avatar.value = null
  attachedToRunningJob = false
  qrStale.value = false
  try {
    const started = await startXxtLogin(engUrl.value, tok.value, { replace })
    if (started.kind === 'busy') {
      // D191：409 不是失败——已有扫码任务在跑（可能来自上一个页面/上一次点击）。
      // 旧逻辑直接把它当错误显示，二维码永远出不来，教师只能关引擎重启。
      // 现在接管该任务：继续轮询它的二维码，提示里说明“已接上正在进行的任务”。
      attachedToRunningJob = true
      loginJobId = started.jobId
      qrStartedAt = Date.now() - started.ageSec * 1000
      loginHint.value = started.ageSec > 0
        ? `已接上正在进行的扫码任务（已运行 ${started.ageSec}s）：正在显示它的二维码……`
        : '已接上正在进行的扫码任务：正在显示它的二维码……'
      if (started.hint) loginHint.value += `\n${started.hint}`
    } else {
      loginJobId = started.jobId
      if (started.replacedJob) {
        loginHint.value = '已取消上一次扫码任务，正在生成新二维码……'
      } else {
        loginHint.value = loginStartedAlive
          ? '已发起重新扫码任务：正在生成新二维码（旧会话可能立即失效）……'
          : '已发起扫码任务：正在生成二维码……'
      }
    }
    void startQrPolling(run)
  } catch (e) {
    qrLoading.value = false
    const msg = maskSensitive(String((e as Error)?.message || e))
    loginHint.value = `启动失败：${msg}（检查引擎在线/playwright 安装项）`
    // 用不带 job_id 的只读状态说明当前引擎看到的阶段（可能是上一轮遗留，引擎会过滤）。
    const st = await fetchXxtLoginState(engUrl.value, tok.value)
    const detail = describeLoginState(st)
    if (detail) loginHint.value += `\n${detail}`
  }
}

/** D192：任务卡住时的“强制重新出码”：先取消引擎里的旧扫码任务，再 replace 出新码。
 *
 * 这是“是否需要退出账号”的替代方案——重新扫码只需换浏览器会话，不需要退出学习通账号。
 */
async function forceReissueQr() {
  loginSeq += 1
  stopLoginPolling()
  qrBlocked.value = false
  const oldJob = loginJobId
  loginHint.value = '正在取消旧的扫码任务并重新出码……'
  if (oldJob) await cancelXxtJob(engUrl.value, tok.value, oldJob)
  loginJobId = ''
  loginJobCheckedAt = 0
  loginStartedAlive = false
  qrcode.value = ''
  qrReady = false
  qrLoading.value = true
  avatar.value = null
  qrStale.value = false
  attachedToRunningJob = false
  await startScan({ replace: true })
}

/** D188：任何 verdict 都可主动重新扫码；先清旧 QR/job 前端状态再发起。 */
async function relogin() {
  if (!confirm('将重新生成登录二维码；旧会话可能立即失效。\n\n确定要重新扫码登录吗？')) return
  loginSeq += 1
  stopLoginPolling()
  loginJobId = ''
  loginJobCheckedAt = 0
  loginStartedAlive = false
  qrcode.value = ''
  qrReady = false
  qrLoading.value = true
  avatar.value = null
  qrStale.value = false
  qrBlocked.value = false
  attachedToRunningJob = false
  webSessionSuspect.value = false
  loginHint.value = '已清除旧二维码/任务状态，正在重新发起扫码登录（会取消旧扫码任务）……'
  await startScan({ replace: true })
}

async function startQrPolling(run: number) {
  const tick = async () => {
    if (run !== loginSeq) return
    await refreshStatus()
    if (run !== loginSeq) return
    // D190：登录任务进行中一律不允许显示旧头像（头像只属于“已登录成功”的收尾态）。
    if (verdict.value !== 'alive') avatar.value = null
    if (verdict.value === 'alive' && !loginStartedAlive) {
      finishLoginSuccess('扫码登录成功，已刷新登录状态与头像')
      return
    }
    // D68：二维码已显示后，若 CLI 登录任务已失败（如超时/检测异常），也要收掉破图态并给出原因。
    // D188：alive 下主动重新扫码时，旧 verdict 仍是 alive，必须盯任务完成态才能收尾。
    if (loginJobId && Date.now() - loginJobCheckedAt > 5000) {
      loginJobCheckedAt = Date.now()
      try {
        const job = await fetchXxtLoginJob(engUrl.value, tok.value, loginJobId)
        if (job.status === 'missing') {
          // D191：接管来的任务可能已随引擎重启消失；二维码也就不再可信。
          qrcode.value = ''
          qrReady = false
          qrLoading.value = false
          loginHint.value = '上一次扫码任务已结束（引擎可能已重启），请点「🔁 重新扫码登录」重新出码'
          stopLoginPolling()
          return
        }
        if (job.status === 'failed') {
          const line = maskSensitive(String((job.lines || []).slice(-1)[0]
            || `任务状态：${job.status}`))
          const st = await fetchXxtLoginState(engUrl.value, tok.value, loginJobId)
          const detail = describeLoginState(st)
          qrcode.value = ''
          qrReady = false
          qrLoading.value = false
          const stage = String(st?.stage || '')
          // D190：任务已失败但状态文件可能是上一轮的 logged_in（清理窗口/写失败），
          // 不能把“任务失败”包装成“已登录”。只有本轮 waiting_scan/timeout/failed 才可信。
          const detailText = /waiting_scan|timeout|failed/.test(stage) ? detail : ''
          const why = /timeout/.test(stage)
            ? '等待扫码超时：二维码可能已过期'
            : (/failed/.test(stage) ? '二维码生成/浏览器阶段失败' : '')
          loginHint.value = `扫码登录失败${why ? `（${why}）` : ''}：${detailText || line}`
          if (!detailText) loginHint.value += `；任务最后一行：${line}`
          stopLoginPolling()
          return
        }
        if (job.status === 'done' && (job.returncode ?? 0) === 0) {
          await refreshStatus()
          if (run !== loginSeq) return
          finishLoginSuccess(loginStartedAlive
            ? '重新扫码登录成功，已刷新登录状态与头像；如需最新课程/班级，请点「刷新发现」'
            : '扫码登录成功，已刷新登录状态与头像')
          return
        }
      } catch { /* 任务状态查询失败时继续等 QR/体检 */ }
    }
    if (!qrReady) {
      // D190：除了探测 /xxt/qr 是否可解码，还要求引擎登录状态已到 waiting_scan
      // （qrExists=true）。否则浏览器刚启动时可能拿到上一轮残留字节或半张图，
      // 画面停在“二维码生成中”太久甚至显示成头像。
      let st = await fetchXxtLoginState(engUrl.value, tok.value, loginJobId)
      if (run !== loginSeq) return
      const qrFiled = st?.qrExists !== false
      const qrStageReady = !st?.stage || /waiting_scan|logged_in/.test(String(st.stage))
      const url = buildQrUrl()
      let imgOk = false
      if (qrFiled && qrStageReady) {
        imgOk = await probeQr(url)
        if (run !== loginSeq) return
        // 图片能解码说明码已落盘；状态文件可能还停在 starting → 以图片为准放行显示。
        if (imgOk && !/waiting_scan|logged_in/.test(String(st?.stage || ''))) {
          st = { ...(st || {}), stage: 'waiting_scan', qrExists: true }
        }
      }
      if (imgOk) {
        if (run !== loginSeq) return
        qrcode.value = url
        qrReady = true
        qrLoading.value = false
        qrStale.value = false
        loginHint.value = attachedToRunningJob
          ? '已接上正在进行的扫码任务，二维码已就绪，请用学习通 App 扫描'
          : '二维码已就绪，请用学习通 App 扫描'
      } else if (loginJobId && Date.now() - qrStartedAt > 12000) {
        try {
          const job = await fetchXxtLoginJob(engUrl.value, tok.value, loginJobId)
          if (job.status !== 'running') {
            const line = (job.lines || []).slice(-1)[0] || `任务状态：${job.status}`
            qrLoading.value = false
            qrStale.value = true
            qrBlocked.value = true
            loginHint.value = `二维码不可用：${line}。请点「🔁 重新扫码登录」重新出码`
            stopLoginPolling()
            return
          }
          // D192：任务还在跑但 45s 仍没有可显示的二维码 → 给出强制重新出码入口，
          // 不再让人对着“二维码生成中”无限等。
          const stalled = (st?.job?.stale === true) || (Date.now() - qrStartedAt > 45000)
          if (stalled) {
            qrBlocked.value = true
            const age = Number(st?.job?.age || 0)
            loginHint.value = `扫码任务已运行 ${age}s 但仍没有可用二维码`
              + `（当前页：${maskSensitive(String(st?.urlHost || '')) || '—'}）。`
              + '可点「⚡ 强制重新出码」取消该任务并重新生成；无需退出学习通账号。'
          }
        } catch { /* 任务状态查询失败时继续重试 QR */ }
      } else if (!loginJobId && st?.jobRunning === true && st?.job?.job_id) {
        // D192：页面刷新过、引擎里仍有任务在跑，且它已经有了二维码 → 直接接上，
        // 不必让教师再点一次（也避免手滑开第二个任务）。
        attachedToRunningJob = true
        loginJobId = String(st.job.job_id)
        qrStartedAt = Date.now() - Number(st.job.age || 0) * 1000
        if (st.qrExists && await probeQr(url)) {
          if (run !== loginSeq) return
          qrcode.value = url
          qrReady = true
          qrLoading.value = false
          loginHint.value = '已接上正在进行的扫码任务，二维码已就绪，请用学习通 App 扫描'
        } else {
          qrLoading.value = true
          loginHint.value = '已接上正在进行的扫码任务，正在等待其二维码生成……'
        }
      } else if (!loginJobId && !qrFiled) {
        // D191：没有任务在跑且引擎说二维码不是本轮的（已清掉/是上一轮残留）→
        // 不能继续挂着“等待扫码”；提示重新出码，并停止空转轮询。
        qrcode.value = ''
        qrReady = false
        qrLoading.value = false
        qrStale.value = true
        loginHint.value = '没有正在等待的扫码任务（二维码已失效或已被清理），请点「🔁 重新扫码登录」重新出码'
        stopLoginPolling()
        return
      } else {
        const stage = String(st?.stage || '')
        // D190：二维码/浏览器阶段已明确失败 → 立刻收尾给出原因，不要一直转圈。
        if (/failed|timeout/.test(stage) && Date.now() - qrStartedAt > 3000) {
          qrcode.value = ''
          qrReady = false
          qrLoading.value = false
          loginHint.value = `扫码登录失败：${describeLoginState(st) || stage}`
          stopLoginPolling()
          return
        }
        const stText = describeLoginState(st)
        loginHint.value = stText || '二维码生成中，请稍候……'
        qrLoading.value = true
      }
    } else {
      loginHint.value = '二维码已就绪，请用学习通 App 扫描'
    }
    if (run === loginSeq) {
      loginTimer = window.setTimeout(tick, qrReady ? 3000 : 1500)
    }
  }
  await tick()
}

/* ---------- 列表（最新 run） ---------- */
interface WorkRow {
  workId: string; name: string; answer_window?: string
  pending?: number | null; submitted?: number | null; unsubmitted?: number | null
  submitted_names?: { name: string; status?: string }[]
  unsubmitted_names?: string[]; sub_not_in_roster?: string[]
  anchor?: { ok?: boolean; notes?: string[]; roster_delta?: number }
}
interface ClassRow { name: string; classId: string; status: string; works: WorkRow[]; roster?: { total?: number | null } ; notes?: string[] }
interface CourseRow { name: string; courseId: string; classes: ClassRow[] }
const runs = ref<{ run_id: string; ts_start?: string; ts_end?: string; classes?: number; works?: number; failures?: number }[]>([])
const extracting = computed(() => xxtJobs.extractJobId !== '')
const extractSubmitting = ref(false)
const curRun = ref<string | null>(null)
const courses = ref<CourseRow[]>([])
const loadSteps = ref<{ action: string; detail?: string; title?: string; url?: string; ts?: string; shot?: string }[]>([])
const curRunFailures = ref<ExtractFailure[]>([])

/* D188：提取失败详情（仅展示；不改变提取写流程/批次合并）。 */
interface ExtractStep { action?: string; detail?: string; title?: string; url?: string; ts?: string }
interface ExtractFailure { scope?: string; ref?: string; kind?: string; detail?: string; hint?: string }
interface ExtractDetail {
  reason: string
  loginRedirect: boolean
  lines: string[]
  steps: ExtractStep[]
  failures: ExtractFailure[]
}
const extractDetail = ref<ExtractDetail | null>(null)

function normalizeExtractSteps(raw: unknown): ExtractStep[] {
  if (!Array.isArray(raw)) return []
  const out: ExtractStep[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    out.push({
      action: o['action'] !== undefined ? String(o['action']) : undefined,
      detail: o['detail'] !== undefined ? String(o['detail']) : undefined,
      title: o['title'] !== undefined ? String(o['title']) : undefined,
      url: o['url'] !== undefined ? String(o['url']) : undefined,
      ts: o['ts'] !== undefined ? String(o['ts']) : undefined,
    })
  }
  return out.slice(-40)
}
function normalizeExtractFailures(raw: unknown): ExtractFailure[] {
  if (!Array.isArray(raw)) return []
  return raw.filter(x => x && typeof x === 'object').slice(0, 30).map((item) => {
    const o = item as Record<string, unknown>
    return {
      scope: o['scope'] !== undefined ? String(o['scope']) : undefined,
      ref: o['ref'] !== undefined ? String(o['ref']) : undefined,
      kind: o['kind'] !== undefined ? String(o['kind']) : undefined,
      detail: o['detail'] !== undefined ? String(o['detail']) : undefined,
      hint: o['hint'] !== undefined ? String(o['hint']) : undefined,
    }
  })
}
function stepUrlIsLogin(url?: string): boolean {
  return /passport|login/i.test(String(url || ''))
}
function setExtractDetail(reason: string, lines: string[],
                          stepsRaw: unknown, failuresRaw: unknown) {
  const steps = normalizeExtractSteps(stepsRaw)
  const failures = normalizeExtractFailures(failuresRaw)
  const hasLoginUrl = steps.some(s => stepUrlIsLogin(s.url))
  if (hasLoginUrl) webSessionSuspect.value = true
  extractDetail.value = {
    reason,
    loginRedirect: hasLoginUrl,
    lines: (lines || []).map(String).slice(-10),
    steps,
    failures,
  }
}
function safeStepUrl(url?: string): string {
  return maskSensitive(String(url || '')).slice(0, 300)
}
const loadingRun = ref(false)
const runMsg = ref('')
const filterMode = ref<'all' | 'hasWorks' | 'empty' | 'fail'>('all')  // T8
/* ---- §24 通知查看卡（只读；数据=最新 run 的 notices[]） ---- */
interface NoticeItem { text: string; href: string }
const noticeClsFilter = ref<string>('')
function noticeOf(cl: ClassRow): NoticeItem[] { return (cl as unknown as { notices?: NoticeItem[] }).notices || [] }
const noticeClasses = computed(() =>
  courses.value.flatMap(c => c.classes).filter(cl => noticeOf(cl).length > 0))
const noticeRows = computed(() => {
  const pool = noticeClasses.value.filter(cl => !noticeClsFilter.value || cl.classId === noticeClsFilter.value)
  const rows: { cls: string; title: string; when: string; read?: string; ratio?: number }[] = []
  for (const cl of pool) {
    for (const it of noticeOf(cl)) {
      const t = it.text || ''
      const wm = t.match(/(\d{2}-\d{2} \d{2}:\d{2}|\d{4}-\d{2}-\d{2})/)
      const rm = t.match(/已读：(\d+)\/(\d+)/)
      rows.push({ cls: cl.name, title: t.replace(/\s*\d{2}-\d{2} \d{2}:\d{2}.*$/, '').slice(0, 60),
                  when: wm ? wm[1] : '', read: rm ? `${rm[1]}/${rm[2]}` : undefined,
                  ratio: rm ? Number(rm[1]) / Math.max(1, Number(rm[2])) : undefined })
    }
  }
  return rows
})

/* 列表项可见性（T8） */
const pinned = ref<string[]>(JSON.parse(localStorage.getItem('xxt-pinned') || '[]') as string[])
const pinCap = ref(Number(localStorage.getItem('xxt-pinCap') || 10) || 10)
const removed = ref<string[]>(JSON.parse(localStorage.getItem('xxt-removed') || '[]') as string[])

function rowBg(cl: ClassRow, idx: number): string {
  if (isPinned(cl)) return 'var(--c-pin-bg, #fffbe8)'
  return idx % 2 === 1 ? 'var(--c-zebra, #f7f9fc)' : 'transparent'
}
function key(cl: ClassRow): string { return `${cl.classId}` }
function isPinned(cl: ClassRow): boolean { return pinned.value.includes(cl.classId) }
function isRemoved(cl: ClassRow): boolean { return removed.value.includes(key(cl)) }

function persistLocal() {
  localStorage.setItem('xxt-pinned', JSON.stringify(pinned.value))
  localStorage.setItem('xxt-removed', JSON.stringify(removed.value))
  localStorage.setItem('xxt-pinCap', String(pinCap.value))
}

function togglePin(cl: ClassRow) {
  const k = cl.classId
  if (isPinned(cl)) {
    pinned.value = pinned.value.filter(x => x !== k)
  } else {
    if (pinned.value.length >= pinCap.value) {
      runMsg.value = `置顶已达上限 ${pinCap.value}（上限可在下方调整）`
      return
    }
    pinned.value.push(k)
  }
  persistLocal()
}

function removeRow(cl: ClassRow) {
  if (!isRemoved(cl)) removed.value.push(key(cl))
  persistLocal()
}

function restoreRemoved() {
  removed.value = []          // 「从学习通恢复列表」：按 20.3 决议=仅回放最近 run JSON（零网络）
  runMsg.value = '已恢复全部行（回放最近 run）'
  persistLocal()
}

const storageStats = ref<XxtStorageStats>({})
const storageMsg = ref('')

async function loadStorageStats() {
  try { storageStats.value = await fetchXxtStorage(engUrl.value, tok.value) } catch { /* noop */ }
}
function fmtBytes(n?: number): string {
  const b = n || 0
  if (b < 1024) return `${b} B`
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`
  return `${(b / 1024 / 1024).toFixed(1)} MB`
}
async function pruneRuns() {
  const maxMb = ((storageStats.value.max_bytes || 0) / 1024 / 1024).toFixed(0)
  if (!confirm(`按容量清理最旧的 run？规则：总数不超过 ${storageStats.value.max_count || 1000} 条，`
    + `总大小不超过 ${maxMb || 50} MB（先到先删）。`)) return
  try {
    const r = await pruneXxtRuns(engUrl.value, tok.value)
    storageMsg.value = `已清理 ${r.removed_count || 0} 条旧 run`
    await refreshRuns()
  } catch (e) { storageMsg.value = `清理失败：${String(e)}` }
}

async function refreshRuns() {
  loadingRun.value = true
  runMsg.value = ''
  try {
    runs.value = await fetchXxtRuns(engUrl.value, tok.value)
    void loadStorageStats()
    if (!runs.value.length) { runMsg.value = '暂无 run（引擎侧 xxt extract run 未产出）'; return }
    await loadRun(runs.value[0].run_id)
  } catch (e) {
    runMsg.value = `引擎不可达：${String(e)}`
  } finally { loadingRun.value = false }
}

/** D74-6：run JSON 防御性归一，任何缺字段的坏数据都不允许拖垮整页渲染。 */
function normalizeCourses(raw: unknown): CourseRow[] {
  if (!Array.isArray(raw)) return []
  const out: CourseRow[] = []
  for (const c of raw) {
    if (!c || typeof c !== 'object') continue
    const co = c as Record<string, unknown>
    const classes: ClassRow[] = []
    const clsRaw = Array.isArray(co['classes']) ? co['classes'] : []
    for (const cl of clsRaw) {
      if (!cl || typeof cl !== 'object') continue
      const clo = cl as Record<string, unknown>
      const clRow: ClassRow = {
        name: String(clo['name'] ?? clo['classId'] ?? '未命名班级'),
        classId: String(clo['classId'] ?? ''),
        status: String(clo['status'] ?? 'unknown'),
        works: Array.isArray(clo['works']) ? (clo['works'] as WorkRow[]) : [],
        roster: (clo['roster'] as { total?: number | null } | undefined) ?? undefined,
        notes: Array.isArray(clo['notes']) ? (clo['notes'] as string[]) : [],
      }
      ;(clRow as unknown as { notices?: unknown }).notices =
        Array.isArray(clo['notices']) ? clo['notices'] : []
      classes.push(clRow)
    }
    out.push({
      name: String(co['name'] ?? co['courseId'] ?? '未命名课程'),
      courseId: String(co['courseId'] ?? ''),
      classes,
    })
  }
  return out
}

async function loadRun(id: string) {
  loadingRun.value = true
  try {
    const raw = (await fetchXxtRun(engUrl.value, tok.value, id)) as Record<string, unknown>
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw['courses'])) {
      throw new Error('该条目不是有效的 run（可能已损坏或不是 run）')
    }
    curRun.value = String(raw['run_id'] || id)
    xxtRun.setCurrentRun(curRun.value)
    courses.value = normalizeCourses(raw['courses'])
    loadSteps.value = ((raw['steps'] as unknown[]) || []) as typeof loadSteps.value
    curRunFailures.value = normalizeExtractFailures(raw['failures'])
    runMsg.value = `run ${curRun.value} 已载入（${courses.value.reduce((a, c) => a + c.classes.length, 0)} 班）`
  } catch (e) {
    runMsg.value = `载入失败：${String(e)}`
  } finally { loadingRun.value = false }
}

function stopExtractPolling() {
  if (extractTimer !== undefined) {
    window.clearTimeout(extractTimer)
    extractTimer = undefined
  }
}

async function runRawForDiagnosis(lines: string[]): Promise<Record<string, unknown> | null> {
  // 只认本 job 输出里出现的 run_id，避免失败时误展示上一条成功 run 的 steps。
  let runId = ''
  for (const m of lines.join('\n').matchAll(/"run_id"\s*:\s*"([^"]+)"/g)) runId = m[1]
  if (!runId) return null
  try {
    const raw = await fetchXxtRun(engUrl.value, tok.value, runId)
    return (raw && typeof raw === 'object') ? raw as Record<string, unknown> : null
  } catch { return null }
}
function countRunClasses(raw: Record<string, unknown> | null): number | null {
  const cs = raw?.['courses']
  if (!Array.isArray(cs)) return null
  let n = 0
  for (const c of cs) {
    if (!c || typeof c !== 'object') continue
    const classes = (c as Record<string, unknown>)['classes']
    if (Array.isArray(classes)) n += classes.length
  }
  return n
}

function pollExtractJob(jobId: string) {
  stopExtractPolling()
  extractDetail.value = null
  const tick = async () => {
    // D73：job_id 可能已在别处结束/清理；旧的 tick 直接退出
    if (xxtJobs.extractJobId !== jobId) return
    try {
      const job = await fetchXxtLoginJob(engUrl.value, tok.value, jobId)
      const lines = job.lines || []
      if (job.status === 'running') {
        const line = lines.slice(-1)[0]
        xxtJobs.setExtractMsg(line ? `提取中：${line.slice(-120)}` : '提取中……')
        runMsg.value = xxtJobs.extractMsg
        extractTimer = window.setTimeout(tick, 1500)
        return
      }
      xxtJobs.finishExtractJob()
      if (job.status === 'done' && (job.returncode ?? 0) === 0) {
        runMsg.value = '提取完成，正在刷新列表与预览索引……'
        await refreshRuns()
        await loadReviewIndex()
        // D188：CLI 退出码 0 但 run 里 0 课程/0 班级，多半是被重定向到登录页；
        // 不能显示“提取完成”，要当成失败并展示 steps/failures。
        const raw = await runRawForDiagnosis(lines)
        const rawClasses = countRunClasses(raw)
        const latest = runs.value[0]
        const zero = rawClasses !== null
          ? rawClasses === 0
          : (!latest || (latest.classes ?? 0) === 0)
        if (zero) {
          const reason = '提取失败：0 课程 / 0 班级 —— 会话可能已失效（提取被跳转到学习通登录页），请点「🔁 重新扫码登录」'
          runMsg.value = reason
          setExtractDetail(reason, lines,
            raw?.['steps'] ?? loadSteps.value, raw?.['failures'] ?? curRunFailures.value)
        }
      } else {
        const reason = `提取失败：${extractJobError(lines.join('\n'))}`
        runMsg.value = reason
        const raw = await runRawForDiagnosis(lines)
        setExtractDetail(reason, lines, raw?.['steps'], raw?.['failures'])
      }
    } catch (e) {
      xxtJobs.finishExtractJob()
      runMsg.value = `提取任务状态查询失败：${String(e)}`
    }
  }
  void tick()
}

async function startExtract() {
  if (extracting.value || extractSubmitting.value) return
  stopExtractPolling()
  extractDetail.value = null
  extractSubmitting.value = true
  runMsg.value = '已提交提取任务：扫描账户课程/班级并提取作业、通知等信息……'
  try {
    const jobId = await startXxtExtract(engUrl.value, tok.value, { skip_notices: false })
    xxtJobs.startExtractJob(jobId)
    runMsg.value = xxtJobs.extractMsg
    pollExtractJob(jobId)
  } catch (e) {
    runMsg.value = `提取启动失败：${String(e)}`
  } finally {
    extractSubmitting.value = false
  }
}

/* ---------- D72 targets 选择提取（发现→勾选→提取） ---------- */
interface TargetClass { name: string; classId: string; works?: string[] }
interface TargetCourse { name: string; courseId: string; classes: TargetClass[] }
const targets = ref<TargetCourse[]>([])
const targetsAt = ref('')
const targetsDiff = ref<XxtTargetsDiff | null>(null)
const targetsAge = ref<number | null>(null)
const targetsHistory = ref(0)
const diffAckAt = ref<string>(localStorage.getItem('xxt-targets-diff-ack') || '')
const TARGET_SEL_KEY = 'xxt-target-selected'
const COURSE_EXPANDED_KEY = 'xxt-expanded-courses'
const targetSel = ref<Record<string, boolean>>({})
const targetQuery = ref('')
function readStoredSet(key: string): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(key) || '[]')
    return new Set(Array.isArray(raw) ? raw.map((x) => String(x)) : [])
  } catch { return new Set() }
}
function readStoredExpanded(): Record<string, boolean> {
  try {
    const raw = JSON.parse(localStorage.getItem(COURSE_EXPANDED_KEY) || '{}')
    return raw && typeof raw === 'object' ? raw as Record<string, boolean> : {}
  } catch { return {} }
}
const expandedCourses = ref<Record<string, boolean>>(readStoredExpanded())
const targetMsg = ref('')
const discoverLoading = ref(false)
const importLoading = ref(false)
const importInput = ref<HTMLInputElement | null>(null)
let discoverTimer: number | undefined

function tkey(c: TargetCourse, k: TargetClass): string { return `${c.courseId}:${k.classId}` }
function isSel(c: TargetCourse, k: TargetClass): boolean {
  return targetSel.value[tkey(c, k)] === true
}
function persistTargetSel() {
  try {
    localStorage.setItem(TARGET_SEL_KEY, JSON.stringify(
      Object.keys(targetSel.value).filter((k) => targetSel.value[k])))
  } catch { /* noop */ }
}
function onClassToggle(c: TargetCourse, k: TargetClass, ev: Event) {
  targetSel.value[tkey(c, k)] = (ev.target as HTMLInputElement).checked
  persistTargetSel()
}
function onCourseToggle(c: TargetCourse, ev: Event) {
  const on = (ev.target as HTMLInputElement).checked
  for (const k of c.classes) targetSel.value[tkey(c, k)] = on
  persistTargetSel()
}
const visibleTargetCourses = computed<TargetCourse[]>(() => {
  const q = targetQuery.value.trim().toLowerCase()
  if (!q) return targets.value
  const out: TargetCourse[] = []
  for (const c of targets.value) {
    if (`${c.name} ${c.courseId}`.toLowerCase().includes(q)) {
      out.push(c)
      continue
    }
    const classes = c.classes.filter(k => `${k.name} ${k.classId}`.toLowerCase().includes(q))
    if (classes.length) out.push({ ...c, classes })
  }
  return out
})
function toggleAll(on: boolean) {
  for (const c of visibleTargetCourses.value) {
    for (const k of c.classes) targetSel.value[tkey(c, k)] = on
  }
  persistTargetSel()
}
function selectedTargets(): TargetCourse[] {
  return targets.value
    .map(c => ({ ...c, classes: c.classes.filter(k => isSel(c, k)) }))
    .filter(c => c.classes.length > 0)
}
function selectedCount(): number {
  return selectedTargets().reduce((a, c) => a + c.classes.length, 0)
}
function selectedClassCount(c: TargetCourse): number {
  return c.classes.filter(k => isSel(c, k)).length
}
function totalClassCount(): number {
  return targets.value.reduce((a, c) => a + c.classes.length, 0)
}
function isCourseExpanded(c: TargetCourse): boolean {
  return expandedCourses.value[c.courseId] === true
}
function persistExpanded() {
  try { localStorage.setItem(COURSE_EXPANDED_KEY, JSON.stringify(expandedCourses.value)) } catch { /* noop */ }
}
function onCourseDetailsToggle(c: TargetCourse, ev: Event) {
  const open = Boolean((ev.target as HTMLDetailsElement).open)
  expandedCourses.value = { ...expandedCourses.value, [c.courseId]: open }
  persistExpanded()
}
function expandAllCourses(on: boolean) {
  const next: Record<string, boolean> = {}
  for (const c of visibleTargetCourses.value) next[c.courseId] = on
  expandedCourses.value = next
  persistExpanded()
}
function stopDiscoverPolling() {
  if (discoverTimer !== undefined) { window.clearTimeout(discoverTimer); discoverTimer = undefined }
}
async function loadTargets() {
  const o = await fetchXxtTargets(engUrl.value, tok.value)
  const current = new Set<string>()
  for (const c of targets.value) for (const k of c.classes) if (isSel(c, k)) current.add(tkey(c, k))
  const saved = current.size ? current : readStoredSet(TARGET_SEL_KEY)
  targets.value = (o.courses || []) as TargetCourse[]
  targetsAt.value = o.discovered_at || ''
  targetsDiff.value = o.diff ?? null
  targetsAge.value = o.age_seconds ?? null
  targetsHistory.value = o.history_count ?? 0
  const sel: Record<string, boolean> = {}
  for (const c of targets.value) for (const k of c.classes) sel[tkey(c, k)] = saved.has(tkey(c, k))
  targetSel.value = sel
  persistTargetSel()
}

function fmtAge(sec: number | null): string {
  if (sec === null || sec === undefined) return '未知'
  if (sec < 3600) return `${Math.max(1, Math.round(sec / 60))} 分钟前`
  if (sec < 86400) return `${Math.round(sec / 3600)} 小时前`
  return `${Math.round(sec / 86400)} 天前`
}
function ageColor(sec: number | null): string {
  if (sec === null || sec === undefined) return 'var(--c-muted)'
  if (sec < 86400) return 'var(--c-ok, #16a34a)'
  if (sec < 7 * 86400) return '#7a5c00'
  return 'var(--c-danger, #dc2626)'
}
const diffCount = computed(() => {
  const c = targetsDiff.value?.counts || {}
  return (c.courses_added || 0) + (c.courses_removed || 0)
    + (c.classes_added || 0) + (c.classes_removed || 0) + (c.renamed || 0)
})
const showDiff = computed(() => diffCount.value > 0 && diffAckAt.value !== targetsAt.value)
function ackDiff() {
  diffAckAt.value = targetsAt.value
  try { localStorage.setItem('xxt-targets-diff-ack', diffAckAt.value) } catch { /* noop */ }
}
function isCourseAdded(c: TargetCourse): boolean {
  return !!targetsDiff.value?.courses_added?.some(x => x.courseId === c.courseId)
}
function courseRename(c: TargetCourse): string {
  const r = targetsDiff.value?.renamed?.find(x => x.courseId === c.courseId && !x.classId)
  return r ? `${r.old} → ${r.new}` : ''
}
function isClassAdded(c: TargetCourse, k: TargetClass): boolean {
  return !!targetsDiff.value?.classes_added?.some(
    x => x.courseId === c.courseId && x.classId === k.classId)
}
function classRename(c: TargetCourse, k: TargetClass): string {
  const r = targetsDiff.value?.renamed?.find(
    x => x.courseId === c.courseId && x.classId === k.classId)
  return r ? `${r.old} → ${r.new}` : ''
}
async function clearTargetsHistory() {
  if (!targetsHistory.value) return
  if (!confirm(`清理发现结果历史快照（保留当前快照）？当前 ${targetsHistory.value} 份。`)) return
  try {
    const n = await clearXxtTargetsHistory(engUrl.value, tok.value)
    targetMsg.value = `已清理 ${n} 份历史快照`
    targetsDiff.value = null
    targetsHistory.value = 0
    ackDiff()
  } catch (e) {
    targetMsg.value = `清理失败：${String(e)}`
  }
}
function pollDiscoverJob(jobId: string) {
  stopDiscoverPolling()
  const tick = async () => {
    try {
      const job = await fetchXxtLoginJob(engUrl.value, tok.value, jobId)
      if (job.status === 'running') {
        const line = (job.lines || []).slice(-1)[0]
        targetMsg.value = line ? `发现中：${line.slice(-120)}` : '发现中……'
        discoverTimer = window.setTimeout(tick, 1500)
        return
      }
      if (job.status === 'done' && (job.returncode ?? 0) === 0) {
        await loadTargets()
        targetMsg.value = `发现完成：${targets.value.length} 门课 / ${totalClassCount()} 个班（默认不选；可折叠课程或搜索后勾选）`
      } else {
        targetMsg.value = `发现失败：${(job.lines || []).slice(-1)[0] || job.status}`
      }
    } catch (e) {
      targetMsg.value = `发现状态查询失败：${String(e)}`
    } finally {
      discoverLoading.value = false
    }
  }
  void tick()
}
async function startDiscover() {
  if (discoverLoading.value) return
  discoverLoading.value = true
  targetMsg.value = '正在只读发现「我教的课」课程/班级……'
  try {
    const jobId = await startXxtDiscover(engUrl.value, tok.value)
    pollDiscoverJob(jobId)
  } catch (e) {
    targetMsg.value = `发现启动失败：${String(e)}`
    discoverLoading.value = false
  }
}
async function extractSelected() {
  if (extracting.value || extractSubmitting.value) return
  const sel = extractionTargets()
  const n = sel.reduce((a, c) => a + c.classes.length, 0)
  if (!n) {
    const selectedClassesWithWorks = selectedTargets().some(c =>
      c.classes.some(k => hasWorks(c, k)))
    targetMsg.value = selectedClassesWithWorks
      ? '所选班级已发现作业清单，但没有勾选任何作业；请在班级行内勾选要提取的作业。'
      : '请先勾选至少一个班级/作业'
    return
  }
  // D74-8：操作前置新鲜度预判（超 7 天给二次确认；不会自动开浏览器）
  try {
    const fr = await fetchXxtFreshness(engUrl.value, tok.value)
    if (fr.level === 'danger') {
      if (!confirm(`发现结果已 ${fmtAge(fr.age_seconds ?? null)} 未刷新，平台可能有新增/删除的班级/作业。\n`
        + `建议先点「刷新发现」；仍要按当前清单提取吗？`)) {
        targetMsg.value = '已取消提取；建议先刷新发现再操作。'
        return
      }
      targetMsg.value = `⚠ 使用 ${fmtAge(fr.age_seconds ?? null)} 前的发现结果提取（已确认继续）`
    } else if (fr.level === 'warn') {
      targetMsg.value = `提示：${fr.hint || '发现结果偏旧'}`
    }
  } catch { /* 引擎不可达时后续提交会报错 */ }
  stopExtractPolling()
  extractDetail.value = null
  extractSubmitting.value = true
  targetMsg.value = `正在提取所选 ${n} 个班${selectedWorksCount() ? ` / ${selectedWorksCount()} 份作业` : ''}……`
  try {
    const jobId = await startXxtExtractTargets(engUrl.value, tok.value, sel, { skip_notices: false })
    xxtJobs.startExtractJob(jobId)
    runMsg.value = xxtJobs.extractMsg
    pollExtractJob(jobId)
  } catch (e) {
    targetMsg.value = `提取启动失败：${String(e)}`
  } finally {
    extractSubmitting.value = false
  }
}
async function extractAppend() {
  if (extracting.value || extractSubmitting.value) return
  if (!curRun.value) { targetMsg.value = '当前没有可追加的批次，请先提取一次'; return }
  const sel = extractionTargets()
  const n = sel.reduce((a, c) => a + c.classes.length, 0)
  if (!n) { targetMsg.value = '请先勾选至少一个班级/作业'; return }
  stopExtractPolling()
  extractDetail.value = null
  extractSubmitting.value = true
  targetMsg.value = `正在追加到批次 ${curRun.value}……`
  try {
    const jobId = await startXxtExtractTargets(engUrl.value, tok.value, sel,
      { skip_notices: false, appendRunId: curRun.value })
    xxtJobs.startExtractJob(jobId)
    runMsg.value = xxtJobs.extractMsg
    pollExtractJob(jobId)
  } catch (e) {
    targetMsg.value = `追加失败：${String(e)}`
  } finally {
    extractSubmitting.value = false
  }
}

function pickImportFile() { importInput.value?.click() }
async function onImportFile(ev: Event) {
  const input = ev.target as HTMLInputElement
  const f = input.files?.[0]
  if (!f) return
  importLoading.value = true
  targetMsg.value = `正在导入 ${f.name}……`
  try {
    const data = JSON.parse(await f.text())
    const r = await importXxtRun(engUrl.value, tok.value, data, f.name)
    targetMsg.value = `已导入 run ${r.run_id || ''}（${r.courses ?? 0} 课 / ${r.classes ?? 0} 班 / ${r.works ?? 0} 作业）`
    await refreshRuns()
  } catch (e) {
    targetMsg.value = `导入失败：${String(e)}`
  } finally {
    importLoading.value = false
    input.value = ''
  }
}

/* ---------- D74-4：作业级惰性展开 ---------- */
const worksCourses = ref<XxtWorksCourse[]>([])
const worksAt = ref('')
const worksLoading = ref(false)
const worksMsg = ref('')
const WORKS_SEL_KEY = 'xxt-works-selected'
const worksSel = ref<Record<string, boolean>>({})
let worksTimer: number | undefined

function stopWorksPolling() {
  if (worksTimer !== undefined) { window.clearTimeout(worksTimer); worksTimer = undefined }
}
function wkey(c: TargetCourse, k: TargetClass, w: XxtWork): string {
  return `${c.courseId}:${k.classId}:${w.workId}`
}
function worksOf(c: TargetCourse, k: TargetClass): XxtWork[] {
  for (const wc of worksCourses.value) {
    if (wc.courseId !== c.courseId) continue
    for (const wcl of wc.classes || []) {
      if (wcl.classId === k.classId) return wcl.works || []
    }
  }
  return []
}
function hasWorks(c: TargetCourse, k: TargetClass): boolean {
  return worksCourses.value.some(wc => wc.courseId === c.courseId
    && (wc.classes || []).some(wcl => wcl.classId === k.classId))
}
function isWorkSel(c: TargetCourse, k: TargetClass, w: XxtWork): boolean {
  return worksSel.value[wkey(c, k, w)] === true
}
function persistWorksSel() {
  try {
    localStorage.setItem(WORKS_SEL_KEY, JSON.stringify(
      Object.keys(worksSel.value).filter((k) => worksSel.value[k])))
  } catch { /* noop */ }
}
function onWorkToggle(c: TargetCourse, k: TargetClass, w: XxtWork, ev: Event) {
  worksSel.value[wkey(c, k, w)] = (ev.target as HTMLInputElement).checked
  persistWorksSel()
}
function selectedWorksCount(): number {
  let n = 0
  for (const c of targets.value) for (const k of c.classes) {
    if (!isSel(c, k)) continue
    for (const w of worksOf(c, k)) if (isWorkSel(c, k, w)) n++
  }
  return n
}
async function loadWorks() {
  const o = await fetchXxtWorks(engUrl.value, tok.value)
  const current = new Set<string>()
  for (const wc of worksCourses.value) for (const wcl of wc.classes || []) {
    for (const w of wcl.works || []) {
      if (worksSel.value[`${wc.courseId}:${wcl.classId}:${w.workId}`] === true) {
        current.add(`${wc.courseId}:${wcl.classId}:${w.workId}`)
      }
    }
  }
  const saved = current.size ? current : readStoredSet(WORKS_SEL_KEY)
  worksCourses.value = (o.courses || []) as XxtWorksCourse[]
  worksAt.value = o.discovered_at || ''
  const sel: Record<string, boolean> = {}
  for (const wc of worksCourses.value) for (const wcl of wc.classes || []) {
    for (const w of wcl.works || []) {
      const key = `${wc.courseId}:${wcl.classId}:${w.workId}`
      sel[key] = saved.has(key)
    }
  }
  worksSel.value = sel
  persistWorksSel()
}
function pollWorksJob(jobId: string) {
  stopWorksPolling()
  const tick = async () => {
    try {
      const job = await fetchXxtLoginJob(engUrl.value, tok.value, jobId)
      if (job.status === 'running') {
        const line = (job.lines || []).slice(-1)[0]
        worksMsg.value = line ? `发现作业中：${line.slice(-120)}` : '发现作业中……'
        worksTimer = window.setTimeout(tick, 1500)
        return
      }
      if (job.status === 'done' && (job.returncode ?? 0) === 0) {
        await loadWorks()
        worksMsg.value = `作业清单已发现：${worksCourses.value.reduce((a, c) => a + (c.classes || []).length, 0)} 个班`
          + ` / 已勾选 ${selectedWorksCount()} 份作业（默认不选，请手动勾选）`
      } else {
        worksMsg.value = `发现作业失败：${(job.lines || []).slice(-1)[0] || job.status}`
      }
    } catch (e) {
      worksMsg.value = `发现作业状态查询失败：${String(e)}`
    } finally {
      worksLoading.value = false
    }
  }
  void tick()
}
async function startDiscoverWorks() {
  if (worksLoading.value) return
  const sel = selectedTargets()
  if (!sel.length) { worksMsg.value = '请先在「发现课程/班级」勾选至少一个班'; return }
  worksLoading.value = true
  worksMsg.value = '正在只读发现所选班级的作业清单……'
  try {
    const jobId = await startXxtDiscoverWorks(engUrl.value, tok.value, sel)
    pollWorksJob(jobId)
  } catch (e) {
    worksMsg.value = `发现作业启动失败：${String(e)}`
    worksLoading.value = false
  }
}
/** 提取用的 targets：班级勾选 + （已发现作业时）只带勾选的 workId。 */
function extractionTargets(): TargetCourse[] {
  const out: TargetCourse[] = []
  for (const c of targets.value) {
    const classes: TargetClass[] = []
    for (const k of c.classes) {
      if (!isSel(c, k)) continue
      if (hasWorks(c, k)) {
        const chosen = worksOf(c, k).filter(w => isWorkSel(c, k, w)).map(w => w.workId)
        if (!chosen.length) continue   // 该班一个作业都没选 → 整班跳过
        classes.push({ name: k.name, classId: k.classId, works: chosen })
      } else {
        classes.push({ name: k.name, classId: k.classId })
      }
    }
    if (classes.length) out.push({ name: c.name, courseId: c.courseId, classes })
  }
  return out
}

/* ---------- D75-1：真实批阅列表预览（本地 review 存档） ---------- */
const reviewOpen = ref(false)
const reviewTitle = ref('')
const reviewStudents = ref<XxtReviewStudent[]>([])
const reviewScored = ref(0)
const reviewLoading = ref(false)
const reviewMsg = ref('')
const reviewWorkRef = ref<XxtReviewImageWork | null>(null)

async function openReview(cl: ClassRow, w: WorkRow) {
  reviewOpen.value = true
  reviewTitle.value = `${cl.name} · ${w.name}`
  reviewStudents.value = []
  reviewScored.value = 0
  reviewLoading.value = true
  reviewMsg.value = ''
  reviewWorkRef.value = reviewIndex.value.find(
    it => it.classId === cl.classId && it.workId === w.workId) || null
  try {
    const r = await fetchXxtReviewStudents(engUrl.value, tok.value, cl.classId, w.workId,
      curRun.value || undefined, { preferManifest: true })
    if (!r.ok) {
      reviewMsg.value = r.error === 'no archived review list'
        ? '本机没有该作业的 review 列表存档或已下载清单；请先执行一次「📥 提取所选」，或点该行「⬇」下载后再预览。'
        : `读取失败：${r.error || ''}`
    } else {
      reviewStudents.value = r.students || []
      reviewScored.value = r.scored || 0
      reviewMsg.value = `共 ${r.count || 0} 人，已有分数 ${r.scored || 0} 人`
        + (r.source === 'manifest' ? '（来自已下载 students.json 清单）' : '')
    }
  } catch (e) {
    reviewMsg.value = `读取失败：${String(e)}`
  } finally {
    reviewLoading.value = false
  }
}
async function openStudentPreview(student: { name?: string }) {
  if (!reviewWorkRef.value) {
    reviewMsg.value = '该作业尚未下载图片/批语：请先点该行的「⬇」下载，再逐生预览。'
    return
  }
  const nm = String(student?.name || '')
  await openReviewWork(reviewWorkRef.value)
  // D239：列表可能来自 review HTML，而图片清单来自 students.json；
  // 两个来源顺序不一定相同，不能拿列表下标直接当 manifest 下标。
  const j = nm ? reviewWorkStudents.value.findIndex((x) => String(x.name || '') === nm) : -1
  reviewWorkIdx.value = j >= 0 ? j : 0
  reviewImgIdxReset()
}
function reviewImgIdxReset() { reviewWorkImgIdx.value = 0; reviewWorkRotate.value = 0 }

function closeReview() { reviewOpen.value = false }

/* ---------- D75-1c/d：批阅图片（按班级/作业文件夹） ---------- */
const reviewIndex = ref<XxtReviewImageWork[]>([])
const reviewIndexStats = ref<{ works?: number; images?: number; bytes?: number }>({})
const reviewDlMsg = ref('')
const reviewDlLoading = ref(false)
let reviewDlTimer: number | undefined

async function loadReviewIndex() {
  try {
    const r = await fetchXxtReviewIndex(engUrl.value, tok.value)
    reviewIndex.value = r.works || []
    reviewIndexStats.value = r.stats || {}
  } catch { /* 引擎离线时忽略 */ }
}
function reviewFileUrl(item: XxtReviewImageWork, fname: string): string {
  return xxtReviewFileUrl(engUrl.value, tok.value, item.classId, item.workId, fname)
}
function stopReviewDlPolling() {
  if (reviewDlTimer !== undefined) { window.clearTimeout(reviewDlTimer); reviewDlTimer = undefined }
}
function pollReviewDl(jobId: string) {
  stopReviewDlPolling()
  const tick = async () => {
    try {
      const job = await fetchXxtLoginJob(engUrl.value, tok.value, jobId)
      if (job.status === 'running') {
        const line = (job.lines || []).slice(-1)[0]
        reviewDlMsg.value = line ? `下载中：${line.slice(-120)}` : '下载作答图片/批语中……'
        reviewDlTimer = window.setTimeout(tick, 1500)
        return
      }
      if (job.status === 'done' && (job.returncode ?? 0) === 0) {
        reviewDlJobId.value = ''
        try { localStorage.removeItem('xxt-review-dl-job') } catch { /* noop */ }
        await loadReviewIndex()
        // D212：展示“新增/更新/未变/归档/孤儿”统计
        const statLine = (job.lines || []).filter(l => l.startsWith('__STATS__')).slice(-1)[0]
        let summary = ''
        if (statLine) {
          try {
            const st = JSON.parse(statLine.slice('__STATS__'.length)) as
              { new?: number; updated?: number; unchanged?: number
                archived?: number; orphans?: number }
            summary = `（新增 ${st.new ?? 0} / 更新 ${st.updated ?? 0} / 未变 ${st.unchanged ?? 0}`
              + ` / 归档 ${st.archived ?? 0} / 清理孤儿 ${st.orphans ?? 0}）`
          } catch { /* 统计解析失败不影响完成提示 */ }
        }
        reviewDlMsg.value = `下载完成${summary}（见下方「批阅图片」文件夹）`
        // 若逐生预览弹窗仍开着，刷新清单，避免继续显示删除/更新前的图片列表。
        if (reviewWorkOpen.value && reviewWorkItem.value) {
          try {
            const m = await fetchXxtReviewWork(engUrl.value, tok.value,
                                               reviewWorkItem.value.classId,
                                               reviewWorkItem.value.workId)
            reviewWorkStudents.value = m.students || []
            reviewWorkIdx.value = Math.min(reviewWorkIdx.value,
                                           Math.max(0, reviewWorkStudents.value.length - 1))
          } catch { /* 刷新失败保留旧清单，下次打开会重读 */ }
        }
      } else {
        reviewDlJobId.value = ''
        try { localStorage.removeItem('xxt-review-dl-job') } catch { /* noop */ }
        reviewDlMsg.value = `下载失败：${(job.lines || []).slice(-1)[0] || job.status}`
      }
    } catch (e) {
      reviewDlMsg.value = `下载状态查询失败：${String(e)}`
    } finally {
      reviewDlLoading.value = false
    }
  }
  void tick()
}
async function downloadReview(c: CourseRow, cl: ClassRow, w: WorkRow) {
  if (reviewDlLoading.value) return
  reviewDlLoading.value = true
  reviewDlMsg.value = `正在下载 ${cl.name} · ${w.name} 的作答图片与批语……`
  try {
    const jobId = await startXxtReviewDownload(engUrl.value, tok.value, {
      courseId: c.courseId, classId: cl.classId, workId: w.workId,
      courseName: c.name, className: cl.name, workName: w.name,
      allowPost: allowPost.value,
    })
    reviewDlJobId.value = jobId
    try { localStorage.setItem('xxt-review-dl-job', jobId) } catch { /* noop */ }
    pollReviewDl(jobId)
  } catch (e) {
    reviewDlMsg.value = `下载启动失败：${String(e)}`
    reviewDlLoading.value = false
  }
}
async function updateReviewWork(it: XxtReviewImageWork,
                                 mode: 'missing' | 'update' | 'comments-only') {
  if (reviewDlLoading.value) return
  reviewDlLoading.value = true
  reviewDlMsg.value = mode === 'missing'
    ? '正在补下缺失（只下载本地不存在的文件，不覆盖已有）……'
    : mode === 'update'
      ? '正在重新下载并更新（内容有变化才覆盖，旧版归档，清理孤儿）……'
      : '正在仅更新批语/分数……'
  try {
    const jobId = await startXxtReviewDownload(engUrl.value, tok.value, {
      courseId: it.courseId || '', classId: it.classId, workId: it.workId,
      className: it.className, workName: it.workName, mode,
      allowPost: allowPost.value,
    })
    reviewDlJobId.value = jobId
    try { localStorage.setItem('xxt-review-dl-job', jobId) } catch { /* noop */ }
    pollReviewDl(jobId)
  } catch (e) {
    reviewDlMsg.value = `更新启动失败：${String(e)}`
    reviewDlLoading.value = false
  }
}

async function pruneReview() {
  if (!confirm('清理 6 个月前的批阅图片/批语？（按作业文件夹时间，独立于 run 历史清理）')) return
  try {
    const n = await pruneXxtReview(engUrl.value, tok.value)
    reviewDlMsg.value = `已清理 ${n} 个旧作业目录`
    await loadReviewIndex()
  } catch (e) { reviewDlMsg.value = `清理失败：${String(e)}` }
}

/* ---------- D75-1e/4：探针 PWA 化 + 逐生两列预览 ---------- */
const allowPost = ref<string[]>(JSON.parse(localStorage.getItem('xxt-review-allow-post') || '[]') as string[])
const probeLoading = ref(false)
const probeMsg = ref('')
const probeResult = ref<XxtReviewProbe | null>(null)
const reviewDlJobId = ref<string>(localStorage.getItem('xxt-review-dl-job') || '')
const reviewWorkOpen = ref(false)
const reviewWorkTitle = ref('')
const reviewWorkItem = ref<XxtReviewImageWork | null>(null)
const reviewWorkStudents = ref<XxtReviewManifestStudent[]>([])
const reviewWorkIdx = ref(0)
const reviewWorkImgIdx = ref(0)
const reviewWorkRotate = ref(0)
const reviewWorkLoading = ref(false)
const curStudent = computed<XxtReviewManifestStudent | null>(() =>
  reviewWorkStudents.value[reviewWorkIdx.value] || null)
const curImages = computed<string[]>(() => curStudent.value?.images || [])

const reviewByClass = computed<Record<string, XxtReviewImageWork[]>>(() => {
  const out: Record<string, XxtReviewImageWork[]> = {}
  for (const it of reviewIndex.value) {
    const k = it.classId || '?'
    if (!out[k]) out[k] = []
    out[k].push(it)
  }
  return out
})
const reviewLayout = ref<'cols' | 'rows'>('cols')
const reviewSearch = ref('')
function layoutKey(it: XxtReviewImageWork): string {
  return `xxt-review-layout:${it.classId}:${it.workId}`
}
function applyLayout(it: XxtReviewImageWork) {
  try { reviewLayout.value = localStorage.getItem(layoutKey(it)) === 'rows' ? 'rows' : 'cols' } catch { reviewLayout.value = 'cols' }
}
function toggleLayout(it: XxtReviewImageWork) {
  reviewLayout.value = reviewLayout.value === 'cols' ? 'rows' : 'cols'
  try { localStorage.setItem(layoutKey(it), reviewLayout.value) } catch { /* noop */ }
}
function toggleCurrentLayout() {
  if (reviewWorkItem.value) toggleLayout(reviewWorkItem.value)
}
function searchStudent() {
  const q = reviewSearch.value.trim()
  if (!q) return
  const i = reviewWorkStudents.value.findIndex(st => (st.name || '').includes(q))
  if (i >= 0) { reviewWorkIdx.value = i; reviewWorkImgIdx.value = 0; reviewWorkRotate.value = 0 }
}
async function purgeReviewWork(it: XxtReviewImageWork) {
  const label = `${it.className || it.classId} · ${it.workName || it.workId}`
  if (!confirm(`彻底删除「${label}」？将删除图片 + students.json 清单，不可恢复。`)) return
  if (!confirm('再次确认：彻底删除该次作业的全部本地批阅数据？')) return
  try {
    await purgeXxtReviewWork(engUrl.value, tok.value, it.classId, it.workId)
    reviewDlMsg.value = `已彻底删除 ${label}`
    await loadReviewIndex()
  } catch (e) { reviewDlMsg.value = `彻底删除失败：${String(e)}` }
}

async function deleteReviewWork(it: XxtReviewImageWork) {
  if (!confirm(`删除 ${it.className || it.classId} · ${it.workName || it.workId} 的图片？`
    + `将删除作答/评语图片，保留 students.json 清单与批语文字记录。`)) return
  try {
    const r = await deleteXxtReviewWork(engUrl.value, tok.value, it.classId, it.workId)
    reviewDlMsg.value = `已删除该次作业图片（作答 ${r.deleted_answer || 0} / 评语 ${r.deleted_comment || 0}，清单保留）`
    await loadReviewIndex()
  } catch (e) { reviewDlMsg.value = `删除失败：${String(e)}` }
}

function unescapeHtml(input?: string): string {
  return (input || '')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;/g, "'")
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
}
function stripHtml(input?: string): string {
  const raw = unescapeHtml(input)
  return raw.replace(/<\s*br\s*\/?>/gi, '\n').replace(/<\/p\s*>/gi, '\n')
    .replace(/<[^>]+>/g, '').replace(/\n{3,}/g, '\n\n').trim()
}
function htmlHasImg(input?: string): boolean {
  return /<img\b/i.test(unescapeHtml(input))
}
const curCommentText = computed(() => {
  const st = curStudent.value
  if (!st) return ''
  return st.comment_text || stripHtml(st.comment)
})
const curCommentStale = computed(() => {
  const st = curStudent.value
  if (!st) return false
  return !st.comment_text && !!st.comment && htmlHasImg(st.comment)
    && !(st.comment_images || []).length
})
const curPQTexts = computed(() => {
  const st = curStudent.value
  if (!st) return []
  if (st.per_question_comment_texts?.length) return st.per_question_comment_texts
  return (st.per_question_comments || []).map(t => stripHtml(t))
})
function persistAllowPost() {
  try { localStorage.setItem('xxt-review-allow-post', JSON.stringify(allowPost.value)) } catch { /* noop */ }
}
function toggleAllowPost(url: string) {
  if (!url) return
  allowPost.value = allowPost.value.includes(url)
    ? allowPost.value.filter(x => x !== url) : [...allowPost.value, url]
  persistAllowPost()
}
async function startProbe(c: CourseRow, cl: ClassRow, w: WorkRow) {
  if (probeLoading.value) return
  probeLoading.value = true
  probeMsg.value = `正在只读探针：${cl.name} · ${w.name}……`
  probeResult.value = null
  try {
    const jobId = await startXxtReviewProbe(engUrl.value, tok.value,
      { courseId: c.courseId, classId: cl.classId, workId: w.workId, sample: 1 })
    const tick = async () => {
      try {
        const job = await fetchXxtLoginJob(engUrl.value, tok.value, jobId)
        if (job.status === 'running') {
          const line = (job.lines || []).slice(-1)[0]
          probeMsg.value = line ? `探针中：${line.slice(-120)}` : '探针中……'
          window.setTimeout(tick, 1500)
          return
        }
        probeResult.value = await fetchXxtReviewProbeLatest(engUrl.value, tok.value)
        probeMsg.value = `探针完成：学生 ${probeResult.value.students?.length || 0} 人，`
          + `被拦截非 GET ${probeResult.value.aborted?.length || 0} 个`
      } catch (e) {
        probeMsg.value = `探针失败：${String(e)}`
      } finally {
        probeLoading.value = false
      }
    }
    void tick()
  } catch (e) {
    probeMsg.value = `探针启动失败：${String(e)}`
    probeLoading.value = false
  }
}
async function refreshReviewIndex() {
  await loadReviewIndex()
  reviewDlMsg.value = '批阅图片目录已刷新'
}
/* ---------- D85 §4：人工批阅栏（本地草稿 + 上传） ---------- */
const gradeDrafts = ref<Record<string, { score?: number; comment?: string; images?: { name: string; data_b64: string }[]; updatedAt?: string }>>({})
const gradeScore = ref<string>('100')          // 默认 100
const gradeComment = ref<string>('')
const gradeImages = ref<{ name: string; data_b64: string }[]>([])
const gradeMsg = ref<string>('')
const gradeSaving = ref<boolean>(false)
const gradeUploading = ref<boolean>(false)
const gradeUnchanged = ref<boolean>(false)
let gradeSaveTimer: number | undefined
let gradePollTimer: number | undefined

/** 班级 cpi：从 /xxt/works（按课程）里取，缺省 '0'。 */
function classCpiOf(courseId: string, _classId: string): string {
  const c = worksCourses.value.find(wc => String(wc.courseId) === String(courseId))
  return String((c && c.cpi) || '0')
}

async function clearGradeDraft() {
  const it = reviewWorkRef.value
  const key = gradeKeyOf(curStudent.value)
  if (!it || !key) return
  if (!window.confirm(`删除「${curStudent.value?.name || key}」的本地批阅草稿？（不影响平台）`)) return
  try {
    const rep = await deleteXxtGradeDraft(engUrl.value, tok.value,
      { classId: it.classId, workId: it.workId, key })
    if (rep?.ok) {
      const next = { ...gradeDrafts.value }
      delete next[key]
      gradeDrafts.value = next
      gradeScore.value = '100'
      gradeComment.value = ''
      gradeImages.value = []
      gradeMsg.value = '已删除本地草稿'
    } else { gradeMsg.value = `删除失败：${rep?.error || '未知错误'}` }
  } catch (e) { gradeMsg.value = `删除失败：${String(e)}` }
}

function gradeKeyOf(stu: XxtReviewManifestStudent | null): string {
  if (!stu) return ''
  return String((stu as { workAnswerId?: string }).workAnswerId || stu.name || '').trim()
}
function gradeDraftFor(key: string) { return key ? (gradeDrafts.value[key] || {}) : {} }

async function loadGradeDrafts() {
  const it = reviewWorkRef.value
  if (!it) { gradeDrafts.value = {}; return }
  try {
    const r = await fetchXxtGradeDrafts(engUrl.value, tok.value, it.classId, it.workId)
    gradeDrafts.value = (r.drafts || {}) as typeof gradeDrafts.value
  } catch { /* 引擎离线时忽略 */ }
}

/** 打开弹窗/切学生时把该生草稿灌进表单（无草稿则分数默认 100）。 */
function initGradeForm() {
  const key = gradeKeyOf(curStudent.value)
  const d = gradeDraftFor(key) as any
  // D175：草稿是**双套**结构 {ai, human, humanMode, revision}；此前只读顶层
  // score/comment（那是 D92 之前的旧单套），双套草稿下永远显示默认 100/空。
  const h = d.human || {}
  const a = d.ai || {}
  const savedRev = String((d.revision || {}).text || '')
  gradeScore.value = h.score !== undefined && h.score !== null ? String(h.score)
    : (a.score !== undefined && a.score !== null ? String(a.score) : '100')
  gradeComment.value = String(h.comment || savedRev || '')
  gradeImages.value = ((h.reportImages || d.images || []) as { name: string; data_b64: string }[]).slice()
  gradeMsg.value = key ? (d.updatedAt ? `本地草稿：${d.updatedAt}` : '（尚无本地草稿）') : ''
  gradeUnchanged.value = false
}

function scheduleGradeSave() {
  if (gradeSaveTimer !== undefined) window.clearTimeout(gradeSaveTimer)
  gradeSaveTimer = window.setTimeout(() => { void saveGradeLocal(true) }, 900)   // 输入即存（防抖）
}

async function saveGradeLocal(silent = false) {
  const it = reviewWorkRef.value
  const key = gradeKeyOf(curStudent.value)
  if (!it || !key) return
  gradeSaving.value = true
  try {
    const scoreNum = gradeScore.value.trim() === '' ? null : Number(gradeScore.value)
    // D175：写**人工套**（human + humanMode=replace），不再写顶层旧字段——
    // 顶层字段会让上传路径（drafts_to_payloads）与逐生审核弹窗读不到 AI/人工区分，
    // 也曾在同一份草稿里叠出 `{ai:{...}, score, comment}` 的混合结构。
    // 不动 reportImages：那是「生成批阅报告」写入的，本页只改分数/批语/附件图。
    const cur = gradeDraftFor(key) as any
    const rep = await saveXxtGradeDraft(engUrl.value, tok.value, {
      classId: it.classId, workId: it.workId, key,
      human_mode: 'replace',
      human: { score: Number.isFinite(scoreNum as number) ? (scoreNum as number) : null,
               comment: gradeComment.value, used: true,
               images: gradeImages.value },
      ...(cur?.student ? { student: String(cur.student) } : {}),
    } as any)
    if (rep?.ok) {
      const t = new Date().toLocaleTimeString()
      gradeDrafts.value = { ...gradeDrafts.value,
        [key]: { ...(cur || {}), human: { score: (scoreNum as number) ?? undefined,
                                          comment: gradeComment.value, used: true,
                                          images: gradeImages.value },
                 humanMode: 'replace', updatedAt: t } }
      gradeMsg.value = `✅ 已保存到本地 ${t}`
      gradeUnchanged.value = false
      if (!silent) { /* 显式保存也走同一路径 */ }
    } else {
      gradeMsg.value = `保存失败：${rep?.error || '未知错误'}`
    }
  } catch (e) {
    gradeMsg.value = `保存失败：${String(e)}`
  } finally {
    gradeSaving.value = false
  }
}

function onGradeImages(ev: Event) {
  const input = ev.target as HTMLInputElement
  const files = Array.from(input.files || [])
  for (const f of files) {
    const reader = new FileReader()
    reader.onload = () => {
      const dataUrl = String(reader.result || '')
      const b64 = dataUrl.split(',')[1] || ''
      if (b64) { gradeImages.value = [...gradeImages.value, { name: f.name, data_b64: b64 }] }
      void saveGradeLocal(true)
    }
    reader.readAsDataURL(f)
  }
  input.value = ''
}
function removeGradeImage(i: number) {
  gradeImages.value = gradeImages.value.filter((_, k) => k !== i)
  void saveGradeLocal(true)
}

function stopGradePolling() {
  if (gradePollTimer !== undefined) { window.clearTimeout(gradePollTimer); gradePollTimer = undefined }
}

async function uploadGradeOne(send: boolean) {
  const it = reviewWorkRef.value
  const key = gradeKeyOf(curStudent.value)
  if (!it || !key) return
  if (gradeUploading.value) return
  gradeUploading.value = true
  try {
    await saveGradeLocal(true)          // 先落本地，保证上传的是最新值
    const jobId = await startXxtGradeUpload(engUrl.value, tok.value, {
      courseId: it.courseId || '', classId: it.classId, cpi: classCpiOf(it.courseId || '', it.classId),
      workId: it.workId, student: key, send,
    })
    gradeMsg.value = send ? '正在上传并提交……' : '正在演练（dry-run，不提交）……'
    stopGradePolling()
    const tick = async () => {
      try {
        const job = await fetchXxtLoginJob(engUrl.value, tok.value, jobId)
        const lines = job.lines || []
        if (job.status === 'running') {
          const last = lines.slice(-1)[0] || ''
          gradeMsg.value = (send ? '上传中：' : '演练中：') + last.slice(-140)
          gradePollTimer = window.setTimeout(tick, 1500)
          return
        }
        gradeUploading.value = false
        if ((job.returncode ?? 0) === 0) {
          gradeMsg.value = send ? '✅ 已上传并提交到平台' : '✅ 演练完成（未提交）；确认无误可点「上传并提交」'
        } else {
          gradeMsg.value = `❌ 上传失败：${extractJobError(lines.join('\n'))}`
        }
      } catch (e) {
        gradeUploading.value = false
        gradeMsg.value = `上传状态查询失败：${String(e)}`
      }
    }
    void tick()
  } catch (e) {
    gradeUploading.value = false
    gradeMsg.value = `上传启动失败：${String(e)}`
  }
}

async function uploadGradeAll() {
  const it = reviewWorkRef.value
  if (!it) return
  const n = Object.keys(gradeDrafts.value).length
  if (!n) { gradeMsg.value = '还没有本地草稿：请先逐个学生填写批语/分数并保存'; return }
  const force = window.confirm(`将上传 ${n} 份本地草稿（含打分）到平台并提交。\n` +
    '默认跳过平台上已批阅的学生。点「确定」开始；已批阅也要覆盖请用「强制覆盖上传」。')
  if (!force) return
  await uploadGradeAllWith(false)
}

async function uploadGradeAllWith(force: boolean) {
  const it = reviewWorkRef.value
  if (!it) return
  if (gradeUploading.value) return
  gradeUploading.value = true
  try {
    const jobId = await startXxtGradeUpload(engUrl.value, tok.value, {
      courseId: it.courseId || '', classId: it.classId, cpi: classCpiOf(it.courseId || '', it.classId),
      workId: it.workId, send: true, force,
    })
    gradeMsg.value = `正在上传全部草稿（${force ? '强制覆盖' : '跳过已批阅'}）……`
    stopGradePolling()
    const tick = async () => {
      try {
        const job = await fetchXxtLoginJob(engUrl.value, tok.value, jobId)
        const lines = job.lines || []
        if (job.status === 'running') {
          gradeMsg.value = `上传中：${(lines.slice(-1)[0] || '').slice(-140)}`
          gradePollTimer = window.setTimeout(tick, 1500)
          return
        }
        gradeUploading.value = false
        if ((job.returncode ?? 0) === 0) gradeMsg.value = '✅ 全部草稿上传完成'
        else gradeMsg.value = `❌ 上传失败：${extractJobError(lines.join('\n'))}`
      } catch (e) {
        gradeUploading.value = false
        gradeMsg.value = `上传状态查询失败：${String(e)}`
      }
    }
    void tick()
  } catch (e) {
    gradeUploading.value = false
    gradeMsg.value = `上传启动失败：${String(e)}`
  }
}

async function openReviewWork(it: XxtReviewImageWork) {
  reviewWorkRef.value = it
  await loadGradeDrafts()
  reviewWorkOpen.value = true
  reviewWorkItem.value = it
  reviewWorkTitle.value = `${it.className || it.classId} · ${it.workName || it.workId}`
  reviewWorkStudents.value = []
  reviewWorkIdx.value = 0
  reviewWorkImgIdx.value = 0
  reviewWorkRotate.value = 0
  reviewSearch.value = ''
  applyLayout(it)
  reviewWorkLoading.value = true
  try {
    const m = await fetchXxtReviewWork(engUrl.value, tok.value, it.classId, it.workId)
    reviewWorkStudents.value = m.students || []
  } catch (e) {
    reviewDlMsg.value = `读取批阅清单失败：${String(e)}`
  } finally {
    reviewWorkLoading.value = false
  }
}
function closeReviewWork() {
  reviewWorkOpen.value = false
  stopGradePolling()
  if (gradeSaveTimer !== undefined) { window.clearTimeout(gradeSaveTimer); gradeSaveTimer = undefined }
}
// 切学生 → 灌入该生本地草稿（分数默认 100）；输入变化 → 防抖自动保存到本地
watch(curStudent, () => { initGradeForm() })
watch([gradeScore, gradeComment], () => { if (reviewWorkOpen.value) scheduleGradeSave() })
onMounted(() => { initGradeForm() })
function prevStudent() {
  if (reviewWorkIdx.value > 0) reviewWorkIdx.value -= 1
  reviewWorkImgIdx.value = 0; reviewWorkRotate.value = 0
}
function nextStudent() {
  if (reviewWorkIdx.value < reviewWorkStudents.value.length - 1) reviewWorkIdx.value += 1
  reviewWorkImgIdx.value = 0; reviewWorkRotate.value = 0
}
function rotateImage(delta: number) {
  reviewWorkRotate.value = (reviewWorkRotate.value + delta + 360) % 360
}
function curImageUrl(f: string): string {
  return reviewWorkItem.value ? reviewFileUrl(reviewWorkItem.value, f) : ''
}

async function deleteCurrentRun() {
  if (!curRun.value) return
  const id = curRun.value
  if (!confirm(`删除历史 run ${id}？将同时删除其 JSON 与截图，不可恢复。`)) return
  try {
    await deleteXxtRun(engUrl.value, tok.value, id)
    runMsg.value = `已删除 ${id}`
    await refreshRuns()
  } catch (e) {
    runMsg.value = `删除失败：${String(e)}`
  }
}

async function removeRun(id: string) {
  if (!confirm(`删除历史 run ${id}？将同时删除其 JSON、截图与 run 级 HTML 存档，不可恢复。`)) return
  try {
    await deleteXxtRun(engUrl.value, tok.value, id)
    runMsg.value = `已删除 ${id}`
    if (curRun.value === id) { curRun.value = null; courses.value = []; loadSteps.value = []; curRunFailures.value = []; extractDetail.value = null }
    await refreshRuns()
  } catch (e) {
    runMsg.value = `删除失败：${String(e)}`
  }
}
async function clearAllRuns() {
  if (!runs.value.length) return
  if (!confirm(`清空全部 ${runs.value.length} 条历史 run？将删除 JSON、run 级截图与 HTML 存档，不可恢复。`)) return
  try {
    const n = await clearXxtRuns(engUrl.value, tok.value)
    curRun.value = null; courses.value = []; loadSteps.value = []; curRunFailures.value = []
    extractDetail.value = null
    runMsg.value = `已清空 ${n} 项历史工件`
    await refreshRuns()
  } catch (e) {
    runMsg.value = `清空失败：${String(e)}`
  }
}

const grouped = computed(() => courses.value.map(c => {
  const pass = (cl: ClassRow): boolean => {
    if (isRemoved(cl)) { return false }
    if (filterMode.value === 'hasWorks') { return cl.works.length > 0 }
    if (filterMode.value === 'empty') { return cl.status === 'empty_confirmed' }
    if (filterMode.value === 'fail') { return cl.status === 'not_extracted' }
    return true
  }
  const visible = c.classes.filter(pass)
  if (filterMode.value === 'hasWorks') { visible.sort((a, b) => b.works.length - a.works.length) }
  const pinnedRows = visible.filter(cl => isPinned(cl))
  const normal = visible.filter(cl => !isPinned(cl))
  return { course: c, pinnedRows, normal, total: visible.length }
}))


onMounted(() => {
  refreshStatus().then(() => { void ensureAvatarLoaded() })
  refreshRuns()
  loadTargets().catch(() => { /* 无历史发现结果时忽略 */ })
  loadWorks().catch(() => { /* 无历史作业清单时忽略 */ })
  loadReviewIndex().catch(() => { /* 无批阅图片目录时忽略 */ })
  if (reviewDlJobId.value) { reviewDlMsg.value = '检测到未完成的下载任务，继续轮询……'; pollReviewDl(reviewDlJobId.value) }
  // D73：切换 tab 回来后恢复提取 job 轮询
  if (xxtJobs.extractJobId) {
    runMsg.value = xxtJobs.extractMsg || '提取任务进行中……'
    pollExtractJob(xxtJobs.extractJobId)
  }
})
onUnmounted(() => { loginSeq += 1; stopLoginPolling(); stopExtractPolling(); stopDiscoverPolling(); stopWorksPolling(); stopReviewDlPolling() })
</script>

<template>
  <section>
    <h2>学习通 <small style="font-weight:400;color:var(--c-muted)">登录 · 只读基本信息（D63 T7/T8；写操作维持 D62 冻结）</small></h2>

    <!-- 登录卡：QR 框 ↔ 头像 -->
    <div class="card">
      <div style="display:flex; gap:24px; align-items:flex-start; flex-wrap:wrap">
        <div style="width:168px; text-align:center">
          <div style="border:1px solid var(--c-border); border-radius:12px; padding:6px; background:#fff; min-height:156px; display:flex; align-items:center; justify-content:center">
            <img v-if="qrcode" :src="qrcode" alt="登录二维码" style="width:150px" />
            <!-- D190：扫码流程一旦开始，头像位只让给二维码；头像只在“已登录且无扫码任务”时显示。 -->
            <div v-else-if="verdict==='alive' && avatar && !loginFlowActive"
                 style="display:flex; flex-direction:column; align-items:center; gap:6px">
              <img :src="avatar" alt="登录头像"
                   style="width:140px; height:140px; border-radius:50%; object-fit:cover" />
            </div>
            <div v-else-if="verdict==='alive' && !loginFlowActive"
                 style="width:140px; height:140px; border-radius:50%; display:flex; align-items:center; justify-content:center; flex-direction:column; background:var(--c-bg,#f7f7f9)">
              <span style="font-size:44px">🎓</span><small>已登录</small>
            </div>
            <div v-else-if="loginFlowActive"
                 style="width:150px; height:150px; display:flex; align-items:center; justify-content:center; flex-direction:column; gap:6px; color:var(--c-muted)">
              <span style="font-size:28px">⏳</span><small>二维码生成中…</small>
            </div>
            <div v-else-if="qrStale"
                 style="width:150px; height:150px; display:flex; align-items:center; justify-content:center; flex-direction:column; gap:6px; color:#b45309">
              <span style="font-size:28px">⌛</span><small>二维码已失效</small>
            </div>
            <span v-else class="hint" style="color:var(--c-muted)">待扫码</span>
          </div>
          <div style="margin-top:6px">
            {{ qrcode ? '请用学习通 App 扫码'
              : (loginFlowActive ? '○ 等待出码'
                : (qrStale ? '⌛ 需重新出码' : (verdict==='alive' ? '● 已登录' : '○ 未登录/失效'))) }}
          </div>
          <div v-if="qrLoading && !qrcode" class="hint" style="color:var(--c-muted); margin-top:4px">
            二维码生成中（浏览器启动约 5–20s）
          </div>
        </div>
        <div style="flex:1; min-width:260px">
          <p class="hint">{{ loginHint || '点击「扫码登录」开始（只扫码，无账密路径）' }}</p>
          <p v-if="sessionInvalid" class="hint"
             style="color:#b91c1c; font-weight:600; background:#fef2f2; border:1px solid #fecaca; border-radius:8px; padding:8px 10px">
            ⚠ 会话已失效，请点「🔁 重新扫码登录」
            <span v-if="safeReasons.length" style="font-weight:400">（原因：{{ safeReasons.join('，') }}）</span>
          </p>
          <p v-else-if="redirectSuspect" class="hint"
             style="color:#b91c1c; background:#fff7ed; border:1px solid #fdba74; border-radius:8px; padding:8px 10px">
            ⚠ 最近一次发现/提取被跳转到学习通登录页：体检可能仍显示已登录，但课程工作台会话已失效。
            请点「🔁 重新扫码登录」后重试。
          </p>
          <p>
            <!-- D190：不再因 verdict=alive 禁用——教师需要随时能重新出码。 -->
            <button class="btn primary" :disabled="qrLoading" @click="startScan()">📷 扫码登录（QR）</button>
            <button class="btn" style="margin-left:8px"
                    :style="sessionInvalid || redirectSuspect ? 'border-color:#dc2626;color:#b91c1c;font-weight:600' : ''"
                    @click="relogin">🔁 重新扫码登录</button>
            <button class="btn" style="margin-left:8px" @click="refreshStatus">🔄 刷新体检</button>
            <!-- D192：任务卡住/二维码出不来时的强制重开（取消旧任务后重新出码）。 -->
            <button v-if="qrBlocked" class="btn"
                    style="margin-left:8px; border-color:#d97706; color:#b45309; font-weight:600"
                    :disabled="qrLoading" @click="forceReissueQr">⚡ 强制重新出码</button>
          </p>
          <p v-if="qrBlocked" class="hint" style="color:#b45306">
            旧的扫码任务可能已卡住（浏览器未退出/二维码已作废）。点「⚡ 强制重新出码」会终止该任务并重新生成二维码；
            <b>不需要退出学习通账号</b>，也无需关闭引擎。
          </p>
          <p class="hint" style="color:var(--c-muted)">
            体检=三信号判活+storage 回写续期（§11）；
            dead 时头像位退回二维码态。
          </p>
        </div>
      </div>
    </div>

    <!-- §24 通知查看卡（只读；数据=最新 run notices[]） -->
    <div class="card" v-if="noticeRows.length">
      <h3>通知 <small style="font-weight:400;color:var(--c-muted)">最新 run 抓取的各班通知（只读；{{ noticeRows.length }} 条）</small></h3>
      <p>
        <label class="field">班级：
          <select v-model="noticeClsFilter" style="width:200px">
            <option value="">全部（{{ noticeClasses.length }} 班有通知）</option>
            <option v-for="cl in noticeClasses" :key="cl.classId" :value="cl.classId">{{ cl.name }}</option>
          </select>
        </label>
      </p>
      <div style="max-height:320px; overflow-y:auto; border:1px solid var(--c-border); border-radius:8px">
        <table style="width:100%; border-collapse:collapse">
          <tbody>
            <tr v-for="(r, i) in noticeRows" :key="i">
              <td style="padding:5px 8px; width:150px">{{ r.cls }}</td>
              <td style="padding:5px 8px">{{ r.title }}</td>
              <td style="padding:5px 8px; width:110px; white-space:nowrap">{{ r.when }}</td>
              <td style="padding:5px 8px; width:90px; white-space:nowrap">
                <span v-if="r.read" :style="r.ratio !== undefined && r.ratio < 0.9 ? 'color:#7a5c00' : ''">已读 {{ r.read }}</span>
                <span v-else class="hint" style="color:var(--c-muted)">—</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- D79：写操作拆分到「发布-学习通」选项卡；本页保留只读/预览 -->
    <div class="card">
      <h3>发公告 / 发布作业 <small style="font-weight:400;color:var(--c-muted)">已拆分到「发布-学习通」选项卡</small></h3>
      <p class="hint">本页负责登录、发现课程/班级、提取批次与作业预览；通知/作业发布请用顶部「发布-学习通」。</p>
    </div>

    <!-- D72 targets：只读发现 → 勾选 → 按需提取；D73-9 旧 run 导入 -->
    <div class="card">
      <h3>发现课程/班级 <small style="font-weight:400;color:var(--c-muted)">只读发现「我教的课」的课程/班级 → 勾选范围 → 提取；也可导入旧 run JSON（D73-9）</small></h3>
      <p>
        <button class="btn primary" :disabled="verdict!=='alive' || discoverLoading" @click="startDiscover">
          {{ discoverLoading ? '发现中…' : (targets.length ? '🔄 刷新发现（只读）' : '🔍 发现课程/班级（只读）') }}
        </button>
        <button class="btn" style="margin-left:8px" :disabled="!targets.length" @click="toggleAll(true)">全选</button>
        <button class="btn" style="margin-left:8px" :disabled="!targets.length" @click="toggleAll(false)">全不选</button>
        <button class="btn" style="margin-left:8px"
                :disabled="!selectedCount() || worksLoading || extracting || extractSubmitting"
                @click="startDiscoverWorks">
          {{ worksLoading ? '发现作业中…' : '📚 发现所选班级的作业（只读）' }}
        </button>
        <button class="btn primary" style="margin-left:8px"
                :disabled="!selectedCount() || extracting || extractSubmitting"
                @click="extractSelected">
          📥 提取所选（{{ selectedCount() }} 个班<template v-if="worksCourses.length"> / {{ selectedWorksCount() }} 份作业</template>）
        </button>
        <button class="btn" style="margin-left:8px"
                :disabled="!selectedCount() || !curRun || extracting || extractSubmitting"
                @click="extractAppend">
          ➕ 追加到当前批次
        </button>
        <button class="btn" style="margin-left:12px" :disabled="importLoading" @click="pickImportFile">
          {{ importLoading ? '导入中…' : '📂 导入旧 run JSON' }}
        </button>
        <input ref="importInput" type="file" accept=".json,application/json" style="display:none" @change="onImportFile" />
      </p>
      <details class="hint" style="margin:6px 0">
        <summary>高级：全量提取账户数据（忽略当前勾选，自动发现全部课程/班级，较慢）</summary>
        <p style="margin:6px 0">
          <button class="btn" :disabled="verdict!=='alive' || extracting || extractSubmitting || loadingRun" @click="startExtract">
            {{ extracting || extractSubmitting ? '全量提取中…' : '📥 全量提取账户数据' }}
          </button>
          <span class="hint">等价于 CLI <code>assist xxt extract --all</code>；仅在确实需要整账户数据时使用。</span>
        </p>
      </details>
      <p v-if="targetMsg" class="hint">{{ targetMsg }}</p>
      <p v-if="targetsAt" class="hint">
        上次发现：{{ targetsAt }}
        （<b :style="{ color: ageColor(targetsAge) }">{{ fmtAge(targetsAge) }}</b>）
        · 历史快照 {{ targetsHistory }} 份
        <button class="btn" style="margin-left:8px" :disabled="!targetsHistory" @click="clearTargetsHistory">🧹 清理发现快照</button>
        <span style="color:var(--c-muted)">（清单仅存本机引擎；默认只发现你教的课）</span>
      </p>
      <p v-if="targetsAge != null && targetsAge > 86400" class="hint"
         :style="{ color: targetsAge > 7 * 86400 ? 'var(--c-danger, #dc2626)' : '#7a5c00' }">
        ⚠ 发现结果已 {{ fmtAge(targetsAge) }} 未刷新，平台上可能有新增/删除的班级；建议先点「刷新发现」。
      </p>
      <div v-if="showDiff" class="hint" style="border:1px dashed var(--c-border); border-radius:8px; padding:8px; margin:6px 0">
        <b>相比上次（{{ targetsDiff?.against_at || '—' }}）的变化：</b>
        新增 {{ targetsDiff?.counts?.courses_added || 0 }} 门课 / {{ targetsDiff?.counts?.classes_added || 0 }} 个班，
        移除 {{ targetsDiff?.counts?.courses_removed || 0 }} 门课 / {{ targetsDiff?.counts?.classes_removed || 0 }} 个班，
        改名 {{ targetsDiff?.counts?.renamed || 0 }} 处。
        <details v-if="(targetsDiff?.courses_removed?.length || targetsDiff?.classes_removed?.length)">
          <summary>查看已移除项</summary>
          <div v-for="x in targetsDiff?.courses_removed || []" :key="'cr' + x.courseId"
               style="text-decoration:line-through; color:var(--c-danger, #dc2626)">
            课程：{{ x.name }}（{{ x.courseId }}）
          </div>
          <div v-for="x in targetsDiff?.classes_removed || []" :key="'kr' + x.courseId + ':' + x.classId"
               style="text-decoration:line-through; color:var(--c-danger, #dc2626)">
            班级：{{ x.courseName || x.courseId }} / {{ x.name }}（{{ x.classId }}）
          </div>
        </details>
        <button class="btn small" style="margin-left:8px" @click="ackDiff">知道了</button>
      </div>
      <p v-if="worksMsg" class="hint">{{ worksMsg }}</p>
      <p v-if="worksAt" class="hint" style="color:var(--c-muted)">
        作业清单发现时间：{{ worksAt }}（默认不选；勾选后才会提取对应作业）
      </p>
      <div v-if="targets.length"
           style="border:1px solid var(--c-border); border-radius:8px; padding:8px">
        <div style="display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin-bottom:8px">
          <input v-model.trim="targetQuery" type="search" placeholder="搜索课程 / 班级 / ID"
                 style="flex:1; min-width:180px; padding:4px 6px" />
          <button class="btn small" :disabled="!visibleTargetCourses.length" @click="expandAllCourses(true)">展开全部</button>
          <button class="btn small" :disabled="!visibleTargetCourses.length" @click="expandAllCourses(false)">折叠全部</button>
          <span class="hint" style="color:var(--c-muted)">已选 {{ selectedCount() }} / {{ totalClassCount() }} 班</span>
        </div>
        <p v-if="!visibleTargetCourses.length" class="hint" style="color:var(--c-muted)">没有匹配的课程/班级。</p>
        <div style="max-height:360px; overflow:auto">
          <details v-for="c in visibleTargetCourses" :key="c.courseId"
                   :open="isCourseExpanded(c)" @toggle="onCourseDetailsToggle(c, $event)"
                   style="margin-bottom:8px; border-bottom:1px solid var(--c-border); padding-bottom:6px">
            <summary style="font-weight:600; cursor:pointer; padding:4px 2px">
              <input type="checkbox"
                     :checked="c.classes.length > 0 && c.classes.every(k => isSel(c, k))"
                     @click.stop @change="onCourseToggle(c, $event)" />
              {{ c.name }}
              <span v-if="isCourseAdded(c)" class="tag" style="background:#dcfce7;color:#166534;padding:1px 6px;border-radius:6px;font-size:12px">新增</span>
              <span v-else-if="courseRename(c)" class="tag" style="background:#ffedd5;color:#9a3412;padding:1px 6px;border-radius:6px;font-size:12px">{{ courseRename(c) }}</span>
              <span class="hint" style="color:var(--c-muted)">
                courseId {{ c.courseId }} · {{ c.classes.length }} 班 · 已选 {{ selectedClassCount(c) }}
              </span>
            </summary>
            <div style="margin:6px 0 0 22px">
              <div v-for="(k, ki) in c.classes" :key="k.classId"
                   :style="{ marginBottom: '8px', padding: '2px 4px', borderRadius: '6px',
                             background: ki % 2 === 1 ? 'var(--c-zebra, #f7f9fc)' : 'transparent' }">
                <label>
                  <input type="checkbox" :checked="isSel(c, k)" @change="onClassToggle(c, k, $event)" />
                  {{ k.name }}
                  <span v-if="isClassAdded(c, k)" class="tag" style="background:#dcfce7;color:#166534;padding:1px 5px;border-radius:6px;font-size:11px">新增</span>
                  <span v-else-if="classRename(c, k)" class="tag" style="background:#ffedd5;color:#9a3412;padding:1px 5px;border-radius:6px;font-size:11px">{{ classRename(c, k) }}</span>
                  <span v-if="hasWorks(c, k)" class="hint" style="color:var(--c-muted)">（{{ worksOf(c, k).length }} 份作业）</span>
                </label>
                <div v-if="hasWorks(c, k)" style="margin:4px 0 0 22px; display:flex; flex-wrap:wrap; gap:12px">
                  <label v-for="w in worksOf(c, k)" :key="w.workId" class="hint">
                    <input type="checkbox" :checked="isWorkSel(c, k, w)" @change="onWorkToggle(c, k, w, $event)" />
                    {{ w.name }}
                    <span style="color:var(--c-muted)">待批 {{ w.pending ?? '-' }} / 已交 {{ w.submitted ?? '-' }} / 未交 {{ w.unsubmitted ?? '-' }}</span>
                  </label>
                  <span v-if="!worksOf(c, k).length" class="hint" style="color:var(--c-muted)">（该班未发现作业）</span>
                </div>
              </div>
              <span v-if="!c.classes.length" class="hint" style="color:var(--c-muted)">（未发现班级）</span>
            </div>
          </details>
        </div>
      </div>
      <p v-else class="hint" style="color:var(--c-muted)">
        点「发现课程/班级」后在此勾选；旧数据可点「导入旧 run JSON」后自动刷新列表。
      </p>
    </div>

    <!-- 列表卡 -->
    <div class="card">
      <h3>发现作业 <small style="font-weight:400;color:var(--c-muted)">提取后按班级/作业展示结果（数据=最近 run JSON）；预览使用同一次提取的存档，点开行看名单</small></h3>
      <p>
        <button class="btn" :disabled="loadingRun" @click="refreshRuns">⟳ 刷新列表（读取已有 run）</button>
        <button class="btn" style="margin-left:8px" @click="restoreRemoved">♻ 从学习通恢复列表（回放最近 run）</button>
        <label class="field" style="margin-left:12px">置顶上限：
          <select v-model.number="pinCap" @change="persistLocal" style="width:80px">
            <option v-for="n in [5,10,15,20]" :key="n" :value="n">{{ n }}</option>
          </select>
        </label>
        <button class="btn" style="margin-left:8px" @click="() => loadRun(curRun || '')" :disabled="!curRun">重载本 run</button>
        <button class="btn" style="margin-left:8px" @click="deleteCurrentRun" :disabled="!curRun">🗑 删除本 run</button>
        <label class="field" style="margin-left:12px">筛选：
          <select v-model="filterMode" style="width:150px">
            <option value="all">全部班级</option>
            <option value="hasWorks">有作业（多→少）</option>
            <option value="empty">确认为 0</option>
            <option value="fail">未提取（失败）</option>
          </select>
        </label>
      </p>
      <p v-if="runMsg" class="hint"
         :style="extractDetail && extractDetail.loginRedirect ? 'color:#b91c1c;font-weight:600' : ''">{{ runMsg }}</p>
      <!-- D188：提取失败/0 课程详情（可折叠；steps/failures 均脱敏展示，不含 cookie/token） -->
      <div v-if="extractDetail"
           style="border:1px solid #fecaca; background:#fef2f2; border-radius:8px; padding:8px; margin:6px 0">
        <p v-if="extractDetail.loginRedirect"
           style="margin:0 0 6px; color:#b91c1c; font-weight:600">
          ⚠ 检测到学习通登录页跳转 → 会话已失效，请点「🔁 重新扫码登录」
        </p>
        <details>
          <summary style="cursor:pointer; color:#b91c1c; font-weight:600">
            提取失败详情（failures {{ extractDetail.failures.length }} 项 / steps {{ extractDetail.steps.length }} 条）
          </summary>
          <div style="margin-top:8px; font-size:12px; color:var(--c-text,#111)">
            <div v-if="extractDetail.lines.length" style="margin-bottom:8px">
              <b>最后任务输出（{{ extractDetail.lines.length }} 行）：</b>
              <pre style="white-space:pre-wrap; word-break:break-all; background:#fff; border:1px solid var(--c-border); border-radius:6px; padding:6px; margin:4px 0">{{ extractDetail.lines.join('\n') }}</pre>
            </div>
            <div v-if="extractDetail.steps.length" style="margin-bottom:8px">
              <b>run steps：</b>
              <div v-for="(s, i) in extractDetail.steps" :key="'st' + i"
                   style="border-top:1px dashed var(--c-border); padding:4px 0">
                <code>{{ s.action || '—' }}</code>
                <span v-if="s.ts" style="color:var(--c-muted)"> · {{ s.ts }}</span>
                <span v-if="s.title"> · {{ s.title }}</span>
                <div v-if="s.detail" style="color:var(--c-muted)">{{ s.detail }}</div>
                <div v-if="s.url" style="word-break:break-all; color:var(--c-muted)">{{ safeStepUrl(s.url) }}</div>
              </div>
            </div>
            <div v-if="extractDetail.failures.length">
              <b>failures：</b>
              <div v-for="(f, i) in extractDetail.failures" :key="'fl' + i"
                   style="border-top:1px dashed var(--c-border); padding:4px 0">
                <span>[{{ f.scope || 'run' }}] {{ f.kind || '—' }}</span>
                <span v-if="f.ref" style="color:var(--c-muted)"> · ref {{ f.ref }}</span>
                <span v-if="f.detail"> · {{ f.detail }}</span>
                <div v-if="f.hint" style="color:var(--c-muted)">{{ f.hint }}</div>
              </div>
            </div>
            <div v-if="!extractDetail.lines.length && !extractDetail.steps.length && !extractDetail.failures.length"
                 style="color:var(--c-muted)">
              任务没有返回可读输出；请重新扫码登录后再试。
            </div>
          </div>
        </details>
      </div>
      <p v-if="runs.length" class="hint" style="color:var(--c-muted)">
        历史 run：
        <select v-model="curRun" @change="loadRun(curRun || '')" style="max-width:240px">
          <option v-for="r in runs" :key="r.run_id" :value="r.run_id">
            {{ r.run_id }}（{{ r.works || 0 }} 作业/失败 {{ r.failures || 0 }}）
          </option>
        </select>
      </p>

      <div v-if="grouped.length" style="border:1px solid var(--c-border); border-radius:8px; overflow:auto">
        <table style="width:100%; border-collapse:collapse; table-layout:fixed">
          <colgroup>
            <col style="width:22%" /><col style="width:44%" /><col style="width:12%" /><col style="width:22%" />
          </colgroup>
          <thead>
            <tr style="position:sticky; top:0; z-index:3; background:var(--c-surface,#fff)">
              <th style="text-align:left; padding:6px 8px">班级</th>
              <th style="padding:6px 8px">作业（待批 / 已交 / 未交）</th>
              <th style="padding:6px 8px">状态</th>
              <th style="padding:6px 8px">操作</th>
            </tr>
          </thead>
          <tbody v-for="g in grouped" :key="g.course.courseId">
            <tr>
              <td colspan="4" style="padding:6px 8px; background:var(--c-bg,#f7f7f9); border-top:1px solid var(--c-border)">
                <b>{{ g.course.name }}</b>
                <span class="hint" style="margin-left:8px; color:var(--c-muted)">courseId {{ g.course.courseId }} · {{ g.pinnedRows.length + g.normal.length }} 班</span>
              </td>
            </tr>
            <tr v-for="(cl, ri) in [...g.pinnedRows, ...g.normal]" :key="cl.classId"
                :style="{ background: rowBg(cl, ri) }">
              <td style="padding:6px 8px; white-space:normal; word-break:break-word">
                {{ cl.name }}{{ isPinned(cl) ? ' 📌' : '' }}
              </td>
              <td style="padding:6px 8px; white-space:normal; word-break:break-word">
                <span v-if="!cl.works.length">–</span>
                <details v-else>
                  <summary style="background:transparent">{{ cl.works.length }} 份</summary>
                  <table style="width:100%; border-collapse:collapse; margin-top:4px; background:transparent">
                    <thead>
                      <tr class="hint" style="color:var(--c-muted); font-size:12px">
                        <th style="text-align:left; padding:2px 4px">作业</th>
                        <th style="padding:2px 4px">待批</th>
                        <th style="padding:2px 4px">已交</th>
                        <th style="padding:2px 4px">未交</th>
                        <th style="padding:2px 4px">预览</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="w in cl.works" :key="w.workId">
                        <td style="padding:2px 4px; white-space:normal; word-break:break-word">{{ w.name }}</td>
                        <td style="padding:2px 4px; text-align:center">{{ w.pending ?? '-' }}</td>
                        <td style="padding:2px 4px; text-align:center">{{ w.submitted ?? '-' }}</td>
                        <td style="padding:2px 4px; text-align:center">{{ w.unsubmitted ?? '-' }}</td>
                        <td style="padding:2px 4px; text-align:center; white-space:nowrap">
                          <button class="btn" style="padding:2px 8px" @click="openReview(cl, w)">👁 预览</button>
                          <button class="btn" style="padding:2px 8px; margin-left:4px"
                                  :disabled="probeLoading" @click="startProbe(g.course, cl, w)">🧪</button>
                          <button class="btn" style="padding:2px 8px; margin-left:4px"
                                  :disabled="reviewDlLoading" @click="downloadReview(g.course, cl, w)">⬇</button>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                  <div style="margin-top:6px; background:transparent">
                    <details style="background:transparent">
                      <summary class="hint" style="background:transparent">未交名单 / 白名单（仅本机教师端可见）</summary>
                      <div v-for="w in cl.works" :key="'n' + w.workId" style="margin:4px 0; font-size:12px">
                        <b>{{ w.name }}</b>：
                        <span>未交（{{ (w.unsubmitted_names || []).length }}）：</span>
                        <span style="word-break:break-all">{{ (w.unsubmitted_names || []).join('、') || '（无差集或本班无名册基准）' }}</span>
                        <span v-if="(w.sub_not_in_roster || []).length "> ｜ 提交但不在名册（白名单）：</span>
                        <span v-if="(w.sub_not_in_roster || []).length" style="word-break:break-all">{{ (w.sub_not_in_roster || []).join('、') }}</span>
                      </div>
                    </details>
                  </div>
                </details>
              </td>
              <td style="padding:6px 8px; text-align:center">
                {{ cl.status === 'extracted' ? '✅' : (cl.status === 'empty_confirmed' ? '∅0' : '⚠ 未提取') }}
              </td>
              <td style="padding:6px 8px; text-align:center; white-space:normal">
                <button class="btn" @click="togglePin(cl)">{{ isPinned(cl) ? '取消置顶' : '📌 置顶' }}</button>
                <button class="btn" style="margin-left:4px" @click="removeRow(cl)">✕ 移出</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else class="hint" style="color:var(--c-muted)">
        暂无列表数据：引擎侧先运行 <code>assist xxt extract --targets …</code> 或在 .scratch 放置 run JSON。
      </p>
    </div>
    <!-- D75-1d 批阅图片：按班级/作业文件夹 + 6 个月清理 -->
    <div class="card" v-if="reviewIndex.length || reviewDlMsg">
      <h3>批阅图片 <small style="font-weight:400;color:var(--c-muted)">按班级/作业分文件夹；图片用「学生_班级+作业_pNN」命名；保留 6 个月，可手动清理</small>
        <button class="btn" style="float:right" @click="pruneReview">🧹 清理 6 个月前</button>
        <button class="btn" style="float:right; margin-right:8px" @click="refreshReviewIndex">🔄 刷新本区</button>
      </h3>
      <p class="hint">
        共 {{ reviewIndexStats.works ?? 0 }} 个作业目录 / {{ reviewIndexStats.images ?? 0 }} 张图 /
        {{ fmtBytes(reviewIndexStats.bytes) }}
        <span v-if="reviewDlMsg">｜{{ reviewDlMsg }}</span>
      </p>
      <p v-if="probeMsg" class="hint">{{ probeMsg }}</p>
      <div v-if="probeResult" class="hint"
           style="border:1px dashed var(--c-border); border-radius:8px; padding:8px; margin:6px 0">
        <b>探针结果</b>：学生 {{ probeResult.students?.length || 0 }} 人
        <div v-for="(d, i) in probeResult.details || []" :key="i">
          {{ d.name }}：图片 {{ d.images }}，作业批语 {{ d.comment_len }} 字，
          题目批语 {{ d.per_question_comments }} 栏，分数 {{ d.score || '—' }}
          <span v-if="d.error" style="color:var(--c-danger,#dc2626)">（{{ d.error }}）</span>
        </div>
        <div v-if="(probeResult.aborted || []).length" style="margin-top:6px">
          <b>被拦截的非 GET 请求（勾选=下次下载放行这些只读请求）：</b>
          <label v-for="(a, i) in probeResult.aborted" :key="i" style="display:block; margin:2px 0">
            <input type="checkbox" :checked="allowPost.includes(a.url || '')"
                   @change="toggleAllowPost(a.url || '')" />
            {{ a.method }} {{ (a.url || '').slice(0, 110) }}
          </label>
        </div>
        <div v-else style="margin-top:4px">没有非 GET 请求被拦截。</div>
      </div>
      <details v-for="(items, cid) in reviewByClass" :key="cid"
               style="border:1px solid var(--c-border); border-radius:8px; margin-bottom:8px">
        <summary style="cursor:pointer; padding:8px; font-weight:600">
          {{ items[0]?.className || cid }}
          <span class="hint" style="color:var(--c-muted)">（{{ items.length }} 次作业）</span>
        </summary>
        <div style="padding:0 8px 8px">
          <div v-for="(it, i) in items" :key="i" style="border-top:1px solid var(--c-border); padding:8px 0">
            <b>{{ it.workName || it.workId }}</b>
            <span class="hint" style="color:var(--c-muted)">
              （作答 {{ it.count }} / 评语 {{ it.comment_count || 0 }} 图 / {{ it.students }} 人 /
              {{ it.zero_image_count ?? 0 }} 人 0 作答图 / {{ fmtBytes(it.bytes) }}<template v-if="it.generated_at"> / {{ it.generated_at }}</template>）
            </span>
            <span v-if="it.images_deleted" class="tag"
                  style="background:#fee2e2;color:#991b1b;padding:1px 6px;border-radius:6px;margin-left:6px">图片已删除（保留清单）</span>
            <button class="btn" style="padding:2px 8px; margin-left:8px" @click="openReviewWork(it)">👁 打开预览</button>
            <button class="btn" style="padding:2px 8px; margin-left:4px" :disabled="reviewDlLoading"
                    title="覆盖有变化的图片/批语，旧版归档到 .history，并清理孤儿文件"
                    @click="updateReviewWork(it, 'update')">🔄 更新（推荐）</button>
            <button class="btn" style="padding:2px 8px; margin-left:4px" :disabled="reviewDlLoading" @click="updateReviewWork(it, 'missing')">⬇ 补下缺失</button>
            <button class="btn" style="padding:2px 8px; margin-left:4px" :disabled="reviewDlLoading" @click="updateReviewWork(it, 'comments-only')">💬 仅更新批语</button>
            <button class="btn" style="padding:2px 8px; margin-left:4px" @click="deleteReviewWork(it)">🗑 删除图片</button>
            <button class="btn" style="padding:2px 8px; margin-left:4px" @click="purgeReviewWork(it)">🗑 彻底删除</button>
            <div v-if="!it.images_deleted && (it.zero_image_students || []).length"
                 class="hint" style="color:#7a5c00">
              0 图学生：{{ (it.zero_image_students || []).join('、') }}
            </div>
            <div v-if="!it.images_deleted" style="display:flex; flex-wrap:wrap; gap:6px; margin-top:6px">
              <img v-for="f in it.images" :key="f" :src="reviewFileUrl(it, f)" :alt="f"
                   style="width:96px; height:72px; object-fit:cover; border:1px solid var(--c-border); border-radius:4px" />
            </div>
          </div>
        </div>
      </details>
    </div>

    <!-- D73-11 历史 run 管理：时间/班级/作业/失败数 + 单删/清空（含 run 级 HTML 存档） -->
    <div class="card" v-if="runs.length">
      <h3>历史 run 管理
        <small style="font-weight:400;color:var(--c-muted)">时间 / 班级 / 作业 / 失败数；删除=JSON+截图+run 级 HTML 存档</small>
        <button class="btn" style="float:right" @click="clearAllRuns">🗑 清空全部历史（{{ runs.length }}）</button>
        <button class="btn" style="float:right; margin-right:8px" @click="pruneRuns">🧹 按容量清理</button>
      </h3>
      <p class="hint" style="color:var(--c-muted)">
        run 工件：{{ storageStats.count ?? runs.length }} 条 / {{ storageStats.max_count ?? 1000 }} 条 ·
        {{ fmtBytes(storageStats.bytes) }} / {{ fmtBytes(storageStats.max_bytes || 50 * 1024 * 1024) }}
        <span v-if="storageMsg">｜{{ storageMsg }}</span>
      </p>
      <div style="max-height:300px; overflow:auto; border:1px solid var(--c-border); border-radius:8px">
        <table style="width:100%; border-collapse:collapse">
          <thead>
            <tr style="position:sticky; top:0; background:var(--c-surface,#fff)">
              <th style="text-align:left; padding:6px 8px">run</th>
              <th style="padding:6px 8px">结束时间</th>
              <th style="padding:6px 8px">班级</th>
              <th style="padding:6px 8px">作业</th>
              <th style="padding:6px 8px">失败</th>
              <th style="padding:6px 8px">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in runs" :key="r.run_id"
                :style="r.run_id === curRun ? 'background:var(--c-pin-bg,#fffbe8)' : ''">
              <td style="padding:6px 8px">{{ r.run_id }}</td>
              <td style="padding:6px 8px; text-align:center">{{ r.ts_end || r.ts_start || '—' }}</td>
              <td style="padding:6px 8px; text-align:center">{{ r.classes ?? 0 }}</td>
              <td style="padding:6px 8px; text-align:center">{{ r.works ?? 0 }}</td>
              <td style="padding:6px 8px; text-align:center">{{ r.failures ?? 0 }}</td>
              <td style="padding:6px 8px; text-align:center; white-space:nowrap">
                <button class="btn" @click="loadRun(r.run_id)">载入</button>
                <button class="btn" style="margin-left:4px" @click="removeRun(r.run_id)">🗑 删除</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- 导航过程展示框（§20.3 方案 A 抽共享组件 D64-b） -->
    <div class="card" v-if="loadSteps.length">
      <h3>Playwright 浏览器操作历史 <small style="font-weight:400;color:var(--c-muted)">按 run 追加；每跳一张缩略图（引擎真会话所拍）</small></h3>
      <ProcessStreamView :run-id="curRun || ''" :steps="loadSteps" :engine-addr="engUrl" :token="tok" />
    </div>

    <!-- D75-1 真实批阅列表预览（本机 review 存档，只读） -->
    <div v-if="reviewOpen" @click.self="closeReview"
         style="position:fixed; inset:0; background:rgba(15,23,42,.45); z-index:80; display:flex; align-items:center; justify-content:center">
      <div style="background:var(--c-card,#fff); border-radius:12px; max-width:min(920px,94vw); max-height:88vh; overflow:auto; padding:16px">
        <h3 style="margin-top:0">批阅列表预览：{{ reviewTitle }}
          <button class="btn" style="float:right" @click="closeReview">关闭</button>
        </h3>
        <p class="hint">
          {{ reviewMsg }}
          <template v-if="reviewWorkRef">（已下载图片/批语，可点「逐生预览」查看两列内容）</template>
          <template v-else>（本机未下载该作业图片/批语；请先点该行「⬇」下载，再逐生预览）</template>
        </p>
        <div v-if="reviewLoading" class="hint">读取中…</div>
        <table v-else-if="reviewStudents.length" style="width:100%; border-collapse:collapse">
          <thead>
            <tr style="background:var(--c-bg,#f7f7f9)">
              <th style="text-align:left; padding:6px 8px">学生</th>
              <th style="padding:6px 8px">分数</th>
              <th style="padding:6px 8px">状态</th>
              <th style="padding:6px 8px">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="s in reviewStudents" :key="s.studentId || s.name">
              <td style="padding:5px 8px">{{ s.name }}</td>
              <td style="padding:5px 8px; text-align:center">{{ s.score || '—' }}</td>
              <td style="padding:5px 8px; text-align:center"
                  :style="{ color: s.graded ? 'var(--c-ok, #16a34a)': '#7a5c00' }">{{ s.status }}</td>
              <td style="padding:5px 8px; text-align:center">
                <button class="btn" style="padding:2px 8px" @click="openStudentPreview(s)">逐生预览</button>
              </td>
            </tr>
          </tbody>
        </table>
        <p v-else class="hint">没有可显示的学生行。</p>
      </div>
    </div>
    <!-- D75-4 逐生两列预览：作答 | 批语；旋转 / 上一位 / 下一位（只读） -->
    <div v-if="reviewWorkOpen" @click.self="closeReviewWork"
         style="position:fixed; inset:0; background:rgba(15,23,42,.5); z-index:85; display:flex; align-items:center; justify-content:center">
      <div style="background:var(--c-card,#fff); border-radius:12px; max-width:min(1100px,96vw); max-height:90vh; overflow:auto; padding:16px">
        <h3 style="margin-top:0">逐生预览：{{ reviewWorkTitle }}
          <span class="hint" style="font-weight:400">（第 {{ reviewWorkIdx + 1 }} / {{ reviewWorkStudents.length }} 位）</span>
          <button class="btn" style="float:right" @click="closeReviewWork">关闭</button>
        </h3>
        <p>
          <button class="btn" :disabled="reviewWorkIdx <= 0" @click="prevStudent">← 上一位</button>
          <button class="btn" style="margin-left:6px"
                  :disabled="reviewWorkIdx >= reviewWorkStudents.length - 1" @click="nextStudent">下一位 →</button>
          <button class="btn" style="margin-left:12px" @click="rotateImage(-90)">↺ 左旋</button>
          <button class="btn" style="margin-left:6px" @click="rotateImage(90)">↻ 右旋</button>
          <label class="field" style="margin-left:12px">搜索学生：
            <input v-model="reviewSearch" @keyup.enter="searchStudent" placeholder="姓名" style="width:120px" />
          </label>
          <button class="btn" style="margin-left:6px" @click="searchStudent">🔍</button>
          <button class="btn" style="margin-left:12px" @click="toggleCurrentLayout">
            {{ reviewLayout === 'cols' ? '⇵ 上下布局' : '⇋ 左右布局' }}
          </button>
          <span class="hint" style="margin-left:8px">
            当前学生：{{ curStudent?.name || '—' }} · 分数 {{ curStudent?.score || '—' }}
          </span>
        </p>
        <div v-if="reviewWorkLoading" class="hint">读取中…</div>
        <div v-else-if="curStudent"
             :style="{ display: 'flex', gap: '14px', alignItems: 'flex-start', flexWrap: 'wrap',
                       flexDirection: reviewLayout === 'rows' ? 'column' : 'row' }">
          <div :style="{ flex: reviewLayout === 'rows' ? 'none' : '1.2', width: reviewLayout === 'rows' ? '100%' : 'auto', minWidth: '280px' }">
            <h4>学生作答（{{ curImages.length }} 张）</h4>
            <div style="display:flex; flex-direction:column; gap:8px; overflow:auto; max-height:64vh;
                        border:1px solid var(--c-border); border-radius:8px; padding:6px">
              <img v-for="(f, i) in curImages" :key="f" :src="curImageUrl(f)" :alt="f"
                   @click="reviewWorkImgIdx = i"
                   :style="{ width: '100%', height: 'auto', objectFit: 'contain',
                             border: reviewWorkImgIdx === i ? '2px solid var(--c-primary,#1d4ed8)' : '1px solid var(--c-border)',
                             borderRadius: '6px',
                             transform: `rotate(${reviewWorkRotate}deg)`,
                             cursor: 'pointer' }" />
              <span v-if="!curImages.length" class="hint" style="color:#7a5c00">
                该生 0 作答图（补交/教师代传时评语里通常有报告图片，见右侧）
              </span>
            </div>
          </div>
          <div :style="{ flex: reviewLayout === 'rows' ? 'none' : '1', width: reviewLayout === 'rows' ? '100%' : 'auto', minWidth: '280px' }">
            <h4>批语 / 评语</h4>
            <div style="border:1px solid var(--c-border); border-radius:8px; padding:8px; min-height:180px">
              <div><b>作业批语：</b></div>
              <div style="white-space:pre-wrap; word-break:break-word">
                {{ curCommentText || '（空）' }}
              </div>
              <img v-for="f in (curStudent.comment_images || [])" :key="f" :src="curImageUrl(f)" :alt="f"
                   style="max-width:100%; margin-top:6px; border:1px solid var(--c-border); border-radius:6px" />
              <p v-if="curCommentStale" class="hint" style="color:#7a5c00">
                ⚠ 该作业是旧版下载：评语图片未本地化（当前只显示文字）。请关闭弹窗后点该行「⬇」重新下载一次。
              </p>
              <div style="margin-top:8px"><b>题目批语：</b></div>
              <div v-for="(t, i) in curPQTexts"
                   :key="i" style="white-space:pre-wrap; word-break:break-word; margin-top:4px">
                第 {{ i + 1 }} 题：{{ t || '（空）' }}
                <img v-for="f in ((curStudent.per_question_comment_images || [])[i] || [])" :key="f"
                     :src="curImageUrl(f)" :alt="f"
                     style="max-width:100%; display:block; margin-top:4px; border:1px solid var(--c-border); border-radius:6px" />
              </div>
              <div v-if="!curPQTexts.length" class="hint">（空）</div>
            </div>
            <div style="margin-top:10px; border:1px solid var(--c-border); border-radius:8px; padding:10px">
              <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap">
                <b>人工批阅</b>
                <label class="field">分数：
                  <input v-model="gradeScore" type="number" min="0" max="100" step="1" style="width:80px" />
                </label>
                <span class="hint">（默认 100；也会同步到平台总分）</span>
                <button class="btn" :disabled="gradeSaving" @click="saveGradeLocal(false)">💾 保存到本地</button>
                <button class="btn" :disabled="gradeUploading" @click="uploadGradeOne(false)">👀 演练上传</button>
                <button class="btn" :disabled="gradeUploading" @click="uploadGradeOne(true)">⬆ 上传并提交</button>
                <button class="btn" :disabled="gradeUploading" @click="uploadGradeAll">⬆⬆ 上传全部批阅（含打分）</button>
                <button class="btn" :disabled="gradeUploading" @click="uploadGradeAllWith(true)">⬆⬆ 强制覆盖上传全部</button>
                <button class="btn" :disabled="gradeSaving" @click="clearGradeDraft">🗑 清除本地草稿</button>
              </div>
              <textarea v-model="gradeComment" rows="4" placeholder="作业批语（纯文本；保存到本地后随上传一并写入平台）"
                        style="width:100%; margin-top:8px; font-family:inherit; padding:6px"></textarea>
              <div style="margin-top:6px; display:flex; align-items:center; gap:8px; flex-wrap:wrap">
                <label class="field">评语图片：
                  <input type="file" accept=".png,.jpg,.jpeg,.webp,.gif" multiple @change="onGradeImages" />
                </label>
                <span v-for="(img, i) in gradeImages" :key="i" class="hint">
                  🖼 {{ img.name }}
                  <a href="javascript:;" @click="removeGradeImage(i)">移除</a>
                </span>
              </div>
              <p class="hint" style="margin:6px 0 0">{{ gradeMsg || '本地草稿仅存本机；上传会在白名单校验后写入平台' }}</p>
            </div>
          </div>
        </div>
        <p v-else class="hint">没有学生记录。</p>
      </div>
    </div>
  </section>
</template>
