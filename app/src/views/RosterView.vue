<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { STUDENT_TAGS, STUDENT_TAG_LABELS } from '../lib/kb'
import {
  SCORE_FAMILY_PRESETS, isIncluded, isFixedFamily, scoreFamilyDesc, scoreFamilyLabel,
  type ScoreFamily,
} from '../lib/roster'
import { columnScoreOf, scoreColumnsOf } from '../lib/rosterXlsx'
import { computeScoresFiltered } from '../lib/roster'
import type { PreviewTable } from '../lib/rosterXlsx'
import { classDirOfRoster, useRosterStore } from '../stores/roster'
import { useTaskpadStore } from '../stores/taskpad'
import { usePackStore } from '../stores/packs'
import { getKbDirHandle } from '../stores/kb'
import { buildBatchManifest, partitionStudentsByTag } from '../lib/classOverlay'
import { parseTaskpad, padInferredTag } from '../lib/taskpad'
import { downloadData, detectCapabilities, fsWriteHint, pickReadFileFsa } from '../lib/fsAccess'
import { useKbStore } from '../stores/kb'
import { useSettingsStore } from '../stores/settings'
import { fetchGradingPacks, fetchGradingScores, saveTagsSnapshot } from '../lib/engineClient'
import { buildSheetSidecar, sidecarFileName, type SheetSidecar } from '../lib/sheetSidecar'
import { stringifyClassHtml, printSheetHtml, expandPadItems,
  type SheetHtmlPadInput, type SheetHtmlStudent } from '../lib/sheetHtml'
import type { KbKind } from '../lib/kb'
import PreviewTableCard from '../components/PreviewTableCard.vue'

/** 班级与标签（M5 成绩管理，docs/05-D18；M-A S1 由"班级与成绩"更名，docs/05-D26）：
 *  名单/成绩导入 + 综合得分 + 自动打 tag + 导出。
 *  成绩源格式预设（docs/05-D19）：固定四类（教务点名册/教务期末/学习通作业统计/
 *  学习通章节测验/雨课堂汇总）按列名 family 语义自动定位分数列，无需用户选列；
 *  custom 保留手动选列。纯前端闭环（不依赖学习通/引擎）。
 *  S2b（docs/14 §VC-3/4/5/6、M-C R3.2/3.3/3.5 收口）：
 *  - VC-4/VC-6 导入预览卡（表头+前3行+列映射说明，PreviewTableCard 复用）；
 *  - VC-5 成绩源宽表（行=学生，列=各源分数列，横向滚动）+ 默认勾选/取消勾选
 *    （score excluding，includeInAggregation）+ 按勾选源重算 + 按单列切分（一列即排）；
 *  - VC-3 整班作业纸预览（docs/13 D43-3/6）：同一打印模板（lib/sheetHtml.ts）渲染；
 *    本页 = 全站唯一整班分层预览入口；lib/classOverlay.ts 只承担 tag→包分段 + manifest。
 *  变体编排（tag→作业纸绑定 + 整班 batch zip）在「作业纸内容」页（单入口，D25）。 */

const roster = useRosterStore()
const pad = useTaskpadStore()
const kbStore = useKbStore()
const settingsStore = useSettingsStore()
const caps = detectCapabilities()
const status = ref('')
/** D149：AI 批阅成绩（一次作业包 = 一列） */
/** 当前班级的 workspace 目录：按 D124「目录名 = 班级真名」推断。 */
const activeClassDir = computed(() => {
  const nm = String(roster.activeMeta?.name || '').trim()
  return nm ? `classes/${nm}` : ''
})

const gradingPicker = ref(false)
const gradingPacks = ref<Array<{ packId: string; name: string; graded: number; at: string }>>([])

async function openGradingPicker() {
  const cd = activeClassDir.value
  if (!cd) { status.value = '请先选择班级（需有班级名称才能定位 workspace 目录）。'; return }
  try {
    const r = await fetchGradingPacks(settingsStore.engineUrl, settingsStore.engineToken, cd)
    if (!r?.ok) { status.value = `读取批阅结果失败：${r?.error || ''}`; return }
    gradingPacks.value = r.packs || []
    gradingPicker.value = true
    if (!gradingPacks.value.length) {
      status.value = '该班级还没有批阅结果：先在「AI 辅助批阅」跑一次批阅。'
    }
  } catch (e) {
    status.value = `读取失败：${String((e as Error).message || e)}（引擎是否在线？）`
  }
}

async function pickGradingPack(g: { packId: string; name: string }) {
  const cd = activeClassDir.value
  const names = roster.students.map((s) => s.name)
  try {
    const r = await fetchGradingScores(settingsStore.engineUrl, settingsStore.engineToken,
                                       cd, g.packId, names)
    if (!r?.ok) { status.value = `读取批阅成绩失败：${r?.error || ''}`; return }
    status.value = roster.addGradingSource({
      packId: g.packId, name: g.name, rows: r.rows || [],
    })
    gradingPicker.value = false
  } catch (e) {
    status.value = `加入失败：${String((e as Error).message || e)}`
  }
}

/** 成绩源添加时的格式预设选择（默认 custom = 旧行为） */
const presetFamily = ref<ScoreFamily>('custom')
// D49-F1：成绩源下拉已移除 roster 预设（名单=「导入名单 xlsx…」专用按钮的唯一入口）；
// addScoreSource 收到 family='roster' 时走单写路径（见 store）
const presetDesc = computed(() => scoreFamilyDesc(presetFamily.value))
const presetIsFixed = computed(() => isFixedFamily(presetFamily.value))

onMounted(() => {
  if (roster.students.length) roster.touch()
})

function pickXlsx(): Promise<File | null> {
  // LAN（http://IP）/Firefox/Safari 下静默降级为 file input（fsAccess 内部处理）
  // D49-F1：accept 扩 .xls/.csv（教务点名册=.xls、成绩 custom 可 .csv——此前只认 .xlsx 是教师导入失败链的一环）
  return pickReadFileFsa('.xlsx,.xls,.csv')
}

/* ---------- VC-4/VC-6 导入预览（表头+前 3 行+列映射说明） ---------- */
const rosterPreview = ref<PreviewTable | null>(null)
const rosterPreviewFile = ref('')

const rosterFailNotice = ref(false)

/** D56-I4：清空当前班级的名单+成绩源+比例（破坏性操作，二次确认）。 */
function clearAllAction() {
  if (!window.confirm(`确认清空当前班级「${roster.activeMeta?.name ?? ''}」的全部名单、成绩源与分组比例？（不可恢复）`)) return
  roster.clearAll()
  status.value = '已清空当前班级的名单/成绩源/分组比例。'
}

async function importRoster() {
  const file = await pickXlsx()
  if (!file) return
  try {
    const { message, preview } = await roster.loadRosterFile(file)
    status.value = message
    rosterPreview.value = preview
    rosterPreviewFile.value = file.name
    rosterFailNotice.value = false
    // D46-2：成功即滚到宽表并 flash 人数 chip（所见即所导）
    requestAnimationFrame(() => {
      document.getElementById('wide-table')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      wideFlash.value = true
      setTimeout(() => { wideFlash.value = false }, 1600)
    })
  } catch (e) {
    const err = e as { message?: string; reason?: string; firstRows?: string[][]; sheetNames?: string[] }
    const hint = err.reason === 'no-name-column' && err.firstRows?.length
      ? `｜文件前 3 行原文：${err.firstRows.map((r) => r.filter((c) => c).slice(0, 6).join(' | ') || '（空行）').join(' ／ ')}` +
        `｜sheets：${(err.sheetNames ?? []).join(', ') || '无'}。如为教务名册且表头缺失，删至仅剩表头行后重试。`
      : ''
    status.value = `名单读入失败：${err.message ?? String(e)}${hint}`
    rosterFailNotice.value = true
    rosterPreview.value = null
  }
}

const wideFlash = ref(false)

/* ---------- D49-F2：班级配置栏 handlers ---------- */
function renameCurrent(name: string) {
  if (!roster.activeMeta) return
  roster.renameClass(roster.activeMeta.id, name || roster.activeMeta.name)
  status.value = `班级名已更新为「${name}」。`
}
function renameCurrentTerm(term: string) {
  if (!roster.activeMeta) return
  roster.renameClass(roster.activeMeta.id, roster.activeMeta.name, term)
  status.value = `学期已更新为「${term}」。`
}
function loadClassAction(cid: string) {
  if (roster.switchClass(cid)) {
    status.value = `已载入班级「${roster.activeMeta?.name ?? cid}」（名单/成绩/标签/产出全部切换）。`
  }
}
async function deleteClassAction(cid: string, name: string) {
  if (!window.confirm(`确认删除班级「${name}」？（其名单/成绩源/产出登记一并清除，IndexedDB 原始文件同步删除；不可恢复）`)) return
  const ok = await roster.deleteClass(cid)
  status.value = ok ? `已删除班级「${name}」。` : '删除失败（班级不存在）。'
}
function rosterTagCountsOf(cid: string): Record<string, number> {
  const out: Record<string, number> = {}
  for (const stu of roster.classes[cid]?.students ?? []) {
    if (stu.tag) out[stu.tag] = (out[stu.tag] ?? 0) + 1
  }
  return out
}
function createClassAction() {
  const name = window.prompt('新班级名称（如：化工251-2026S1）：', `班级${roster.classOrder.length + 1}`)
  if (name === null) return
  const cid = roster.createClass(name.trim() || undefined)
  status.value = `已新建并切换到班级「${name}」（名单/成绩从零开始；分组比例沿用上一班级配置）。`
  void cid
}

async function addSource() {
  const file = await pickXlsx()
  if (!file) return
  try {
    const { message } = await roster.addScoreSource(file, presetFamily.value)
    status.value = message
  } catch (e) {
    status.value = `成绩源读入失败：${(e as Error).message}`
    
  }
}

/** 源内切换格式预设：需要原始 xlsx 重新解析（固定四类按 family 语义重新定位） */
async function reparseSource(idx: number) {
  // D46-3：IndexedDB 有原始文件 → 直接重解析（免二次选文件）；无 → 回退旧流程选文件
  try {
    if (roster.sources[idx]?.uid) {
      const msg = await roster.reparseFromRaw(idx)
      status.value = msg
      if (!msg.startsWith('已按')) {
        // 无 raw（旧数据/IDB 丢失）→ 走手动选文件
        const file = await pickXlsx()
        if (!file) return
        const family = roster.sources[idx]?.family ?? 'custom'
        await roster.rescoreWithFamily(idx, file, family)
        status.value = `已按 ${scoreFamilyLabel(family)} 重新解析成绩源「${roster.sources[idx]?.name ?? ''}」。`
      }
      return
    }
    const file = await pickXlsx()
    if (!file) return
    const family = roster.sources[idx]?.family ?? 'custom'
    await roster.rescoreWithFamily(idx, file, family)
    status.value = `已按 ${scoreFamilyLabel(family)} 重新解析成绩源「${roster.sources[idx]?.name ?? ''}」。`
  } catch (e) {
    status.value = `成绩源重新解析失败：${(e as Error).message}`
  }
}

/** D47-5：列勾选（store toggle + 即时状态回显） */
async function colToggleMsg(idx: number, name: string) {
  status.value = roster.toggleSourceColumn(idx, name)
}

/* ---------- D46-3：成绩源行内👁预览（IndexedDB raw 即时重建 PreviewTable） ---------- */
const sourceRowPreview = ref<PreviewTable | null>(null)
const sourceRowPreviewFile = ref('')

/* ---------- B1：多 sheet 源的行内 sheet 切换（raw 留存时列出全部 sheet） ---------- */
const sheetChoices = ref<Record<number, string[]>>({})

async function toggleSheetPicker(idx: number) {
  if (sheetChoices.value[idx]) { delete sheetChoices.value[idx]; return }
  const names = await roster.listSourceSheets(idx)
  if (names.length <= 1) {
    status.value = names.length === 1 ? '该文件只有 1 张 sheet，无需切换。' : '无留存原始文件：「重解析」重新选文件后可用。'
    return
  }
  sheetChoices.value = { ...sheetChoices.value, [idx]: names }
}

async function switchSourceSheet(idx: number, ev: Event) {
  const name = (ev.target as HTMLSelectElement).value
  const msg = await roster.setSourceSheet(idx, name)
  status.value = msg
  const next = { ...sheetChoices.value }
  delete next[idx]
  sheetChoices.value = next
}

async function previewSourceRow(idx: number) {
  try {
    const pv = await roster.previewSource(idx)
    if (!pv) {
      status.value = '该源暂无原始文件留存（早期导入的数据）：点「重选文件解析」一次即可启用回看。'
      return
    }
    sourceRowPreview.value = pv
    sourceRowPreviewFile.value = roster.sources[idx]?.fileName ?? ''
  } catch (e) {
    status.value = `预览失败：${(e as Error).message}`
  }
}

/* ---------- D168：把本次 tag 结果冻结成某作业包的快照 ----------
 * 教师使用习惯（docs/112-D168 §3.3）：预览整班作业纸后**打印 PDF**，
 * 不生成 batch/json —— 元数据会丢。所以在「重算并打 tag」时把 roster 固化下来。
 * 不选作业包 = 只更新班级 roster（旧行为不变）。 */
const snapshotPackId = ref('')
const snapshotMsg = ref('')
const snapshotBusy = ref(false)

const snapshotPackOptions = computed(() =>
  (packStore.packs || []).map((p) => ({ id: p.id, name: (p as any).name || p.id })))
const snapshotPackIsCurrent = computed(() =>
  !!snapshotPackId.value && snapshotPackId.value === packStore.currentId)

/** D245：默认跟当前作业纸设计包一致，减少“选了别的包却刷新快照”的误操作。
 *  用户主动改选后不强制拉回，只在写快照/刷新时做二次确认。 */
watch(() => packStore.currentId, (id) => {
  if (id && !snapshotPackId.value) snapshotPackId.value = id
}, { immediate: true })

async function freezeSnapshotIfChosen(force = false, sourceOverride = '') {
  const pid = String(snapshotPackId.value || '').trim()
  const meta = roster.activeMeta
  if (!pid || !meta) return null
  // D242：与 roster 自动落盘同口径解析 classDir（classmap 优先），否则快照可能
  // 写到 `classes/<班级名>`，而批阅/名单在 classmap 映射目录。
  const cd = await classDirOfRoster({ id: meta.id, name: meta.name })
  if (!cd) return null
  snapshotBusy.value = true
  try {
    const r = await saveTagsSnapshot(settingsStore.engineUrl, settingsStore.engineToken, {
      classDir: cd, packId: pid,
      // D241：快照必须显式取**当前 roster 的 tag**（含批量/逐生手动覆盖）。
      // 批量打 tag 现在也走 setManualTag，因此这里的 tag 值就是教师最终看到的 tag。
      students: roster.students.map((x) => ({
        number: x.number, name: x.name, tag: x.tag,
        // D241：同时记录综合分与“手动覆盖”来源，便于核对快照里的 tag 是否来自
        // 批量/逐生手动打 tag，而不是自动切分结果。
        ...(typeof x.score === 'number' ? { composite: x.score } : {}),
        manualTag: !!x.manualTag, punish: !!x.punish })),
      source: sourceOverride || (force ? 'manual-refresh' : 'recompute-tags'),
      force,
    })
    snapshotMsg.value = r?.ok
      ? (force
          ? `✅ 已用当前名单刷新「${pid}」的学生→tag 快照（${r.count} 人）`
          : (r.created
              ? `✅ 已冻结「${pid}」的学生→tag 快照（${r.count} 人）`
              : `ℹ 「${pid}」快照已存在，未覆盖（${r.skipped || ''}）。如需更新请点「刷新快照」`))
      : `❌ 快照写入失败：${r?.error || '未知错误'}`
    return r
  } catch (e) {
    snapshotMsg.value = `快照写入失败：${String((e as Error).message || e)}`
    return null
  } finally { snapshotBusy.value = false }
}

/** D241：手动 tag 变更后同步快照状态。
 *
 *  - 尚未关联作业包：当前名单已更新，但不会有快照；
 *  - 该包还没有快照：立即冻结一份（包含刚打的 tag）；
 *  - 该包已有快照：**不自动覆盖**（批阅中途改快照会破坏历史可复现性），
 *    但明确提示教师点「🔄 刷新快照」把本次手动 tag 写进去。
 */
async function syncSnapshotAfterManualTag(what = '手动 tag') {
  const pid = String(snapshotPackId.value || '').trim()
  if (!pid) return
  const r = await freezeSnapshotIfChosen(false, 'manual-tags')
  if (r?.ok && r.created) {
    snapshotMsg.value = `✅ 已把${what}写入「${pid}」快照（${r.count} 人）`
  } else if (r?.ok && !r.created) {
    snapshotMsg.value = `⚠ 当前名单的${what}已更新，但「${pid}」快照已存在；`
      + '为避免破坏历史依据未自动覆盖。请点「🔄 刷新快照」把本次手动 tag 同步进去。'
  }
}

/** D239：教师显式刷新某包快照。覆盖前引擎会自动存 `roster-tags/_history/` 副本；
 *  但这一步会改变该包后续审计/批阅的依据，必须二次确认。 */
async function refreshSnapshot() {
  const pid = String(snapshotPackId.value || '').trim()
  if (!pid) return
  const currentPack = String(packStore.currentId || '').trim()
  const differs = !!currentPack && pid !== currentPack
  const base = `将用当前名单的 tag 覆盖作业包「${pid}」已冻结的 roster 快照。\n`
    + `名单人数：${roster.students.length} 人\n`
    + (differs ? `\n⚠ 该包不是当前作业纸设计包「${currentPack}」。\n`
        + '这会使该包后续批阅/tag 审计以本次名单为准；如果选错包，历史 tag 关联会被新快照覆盖。\n' : '')
    + '\n覆盖前会自动保留历史副本，可在批阅页「整包撤销」。'
  if (differs) {
    const typed = window.prompt(base + `\n\n如确认覆盖，请输入作业包 id：${pid}`)
    if (typed !== pid) return
  } else if (!confirm(base + '\n\n继续？')) return
  await freezeSnapshotIfChosen(true)
}

/** D170-T8：选择了作业包就**立即**冻结快照（不等"写回"）。
 *  快照是"当时的名单"，与是否写回 workspace 无关；先绑后写更符合直觉。 */
async function onSnapshotPackChange() {
  snapshotMsg.value = ''
  if (!snapshotPackId.value) return
  if (packStore.currentId && snapshotPackId.value !== packStore.currentId) {
    if (!window.confirm(
      `⚠ 所选关联包「${snapshotPackId.value}」不是当前作业纸设计包「${packStore.currentId}」。\n\n`
      + '快照会使用当前名单的 tag，但后续整班预览/批阅通常按当前作业纸设计包进行。\n'
      + '如果不是有意切换，请取消并检查作业包选择。仍要继续吗？')) {
      snapshotPackId.value = packStore.currentId
      return
    }
  }
  await freezeSnapshotIfChosen()
  // 关联后即可用该包的作业纸预览整班（不再要求回作业纸设计页载入）
  classPreviewPackOverride.value = snapshotPackId.value
}

/** 整班预览使用的作业包：优先"关联的包"，否则当前包（D170-T8）。 */
const classPreviewPackOverride = ref('')

function recompute() {
  if (!roster.students.length) {
    status.value = '请先导入/手动建立名单。'
    return
  }
  status.value = roster.recomputeFromChecked()
  void freezeSnapshotIfChosen()
}

/* ---------- D46-4 总览导出 xlsx（SheetJS aoa；未勾选源列保留、表头加"[未参与]"标注） ---------- */
const overviewMsg = ref('')
async function exportOverviewXlsx() {
  try {
    const XLSX = (await import('xlsx')).default ?? await import('xlsx')
    const headers = ['姓名', '学号', '班级', ...wideHeaders.value.map((h) => `${h.label}${h.excluded ? '' : (h.included ? '' : '[未参与]')}`), '综合得分', 'tag', 'punish']
    const rows: (string | number)[][] = [headers]
    for (const r of wideRows.value) {
      const stu = roster.students.find((s) => s.name === r.name && s.number === r.number)
      rows.push([r.name, r.number, stu?.class ?? '', ...r.cells.map((c) => c === '' ? '' : Number(c)), r.composite === '' ? '' : Number(r.composite), stu?.tag ?? '', stu?.punish ? '是' : ''])
    }
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), '全部成绩总览')
    const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' })
    downloadData(new Blob([out], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
      `成绩总览-${new Date().toISOString().slice(0, 10)}.xlsx`)
    overviewMsg.value = `已导出 ${roster.students.length} 生 × ${wideHeaders.value.length} 源总览（未勾选源列标"[未参与]"）。`
  } catch (e) {
    overviewMsg.value = `导出失败：${(e as Error).message}`
  }
}

/* ---------- VC-5 成绩源宽表：行=学生，列=各源分数列（横向滚动） ---------- */
/** 宽表行：学生 + 每个源该生的分数（'' = 该源无此生分数） */
interface WideRow { name: string; number: string; cells: string[]; composite: string }
const scoreSources = computed(() => roster.sources)
/** D55-H3：总览列 = 每源 × 每勾选列（一个源可多列）；列头带权重输入与单列切分。 */
interface WideHeader {
  si: number; ci: number
  label: string; title: string
  included: boolean; excluded: boolean
  col: { name: string; index: number; weight: number } | null
}
const wideHeaders = computed<WideHeader[]>(() =>
  scoreSources.value.flatMap((s, si): WideHeader[] => {
    if (s.family === 'roster') {
      return [{ si, ci: -1, label: s.name || s.fileName || '点名册', title: '教务点名册：仅接表不计分',
                included: false, excluded: true, col: null }]
    }
    const cols = scoreColumnsOf(s)
    return cols.map((col, ci): WideHeader => ({
      si, ci,
      col,
      label: s.name ? `${s.name}·${col.name}` : col.name,
      title: `${s.fileName} · family=${s.family} · 列：${col.name} · 权重 ${col.weight ?? 1}`,
      included: isIncluded(s) && Number(col.weight ?? 1) > 0,
      excluded: false,
    }))
  }))
/** D94-T3：总览显示顺序（默认点名册；可选按加权成绩 升/降）。 */
const orderedWideRows = computed<WideRow[]>(() => {
  const rows = wideRows.value
  const idx = sortedIdx(roster.students, overviewSort.value)
  return idx.map((i) => rows[i]).filter(Boolean)
})
const wideRows = computed<WideRow[]>(() => {
  const headers = wideHeaders.value
  // D46-4/D55-H3 综合得分列：按当前勾选源×列"干跑"原始分加权平均（不落库；正式写入走「重算并打 tag」）
  const shadow = roster.students.map((s) => ({ ...s }))
  try { computeScoresFiltered(shadow, scoreSources.value.filter(isIncluded)) } catch { /* noop */ }
  const compMap = new Map(shadow.map((s) => [`${s.name}\u0000${s.number}`, s.score]))
  return roster.students.map((stu) => ({
    name: stu.name,
    number: stu.number,
    cells: headers.map((h) => {
      if (!h.col || h.excluded) return ''
      const v = columnScoreOf(scoreSources.value[h.si], h.col, stu.name, stu.number)
      return typeof v === 'number' && Number.isFinite(v) ? String(v) : ''
    }),
    composite: (() => {
      const c = compMap.get(`${stu.name}\u0000${stu.number}`)
      return typeof c === 'number' && Number.isFinite(c) ? c.toFixed(2) : ''
    })(),
  }))
})
/** 勾选状态摘要（显示在宽表上方） */
const checkedSummary = computed(() => {
  const inc = scoreSources.value.filter((s) => s.includeInAggregation !== false && s.family !== 'roster')
  const exc = scoreSources.value.filter((s) => s.includeInAggregation === false)
  const parts: string[] = []
  if (inc.length) parts.push(`勾选参与综合得分 ${inc.length} 列（${inc.map((s) => s.name).join('、')}）`)
  if (exc.length) parts.push(`已排除 ${exc.length} 列（${exc.map((s) => s.name).join('、')}）`)
  return parts.join('；') || '尚无计分成绩源（roster 接表源不计分）。'
})
/** 多列加权语义提示（宽表下方的操作说明） */
const wideHint = computed(() =>
  `多列加权口径：综合得分 = Σ(原始分 × 列权重) / Σ列权重（D55-H3；不再做班内最高分归一）。`)

/** 单列切分按钮（一列即排） */
function tagBySingleColumn(si: number, colName?: string) {
  if (!roster.students.length) { status.value = '请先导入/手动建立名单。'; return }
  status.value = roster.tagByColumn(si, colName)
}
function toggleColumnInclude(si: number, colName: string, on: boolean) {
  status.value = roster.toggleColumnInclude(si, colName, on)
}
function setColumnWeight(si: number, colName: string, raw: string) {
  const w = Number(raw)
  status.value = roster.setColumnWeight(si, colName, Number.isFinite(w) ? w : 1)
}


/* ---------- VC-3 整班作业纸预览（HTML overlay，纯前端不依赖引擎） ---------- */
const showClassPreview = ref(false)
const classPreviewHtml = ref('')
const classPreviewMsg = ref('')
const classPreviewManifest = ref('')
const previewingClass = ref(false)

/** D57-1：整班输出内容开关（默认=学生版：不含答案；水印/页码保持现状勾选）。 */
const classIncludeAnswers = ref(false)
const classIncludeWatermark = ref(true)
const classIncludePageText = ref(true)

/** 兜底包（--default 语义，预览用）：名单里有 tag 但无包绑定的学生指定兼任变体 */
const classPreviewFallbackId = ref('')
/** D88-b：未出页学生（tag 未绑定任何作业纸且未选兜底变体） */
const classPreviewUnmatched = ref<string[]>([])

/** D43-3/D43-6 收口：整班预览改用 stringifySheetHtml（与 CLI assignment.html.j2 同一模板）。
 *  数组分段 = lib/classOverlay.partitionStudentsByTag（tag→包，--default 兜底同口径）；
 *  每包段内学生 → expandPadItems 取题帧；KaTeX 相对路径（同源 ./katex/，离线也渲染）。 */
const packStore = usePackStore()

/** D127：整班预览**跟随当前选中的作业包**。
 *
 *  此前用 `pad.savedJsons()`（全库）按 tag 反推 → 同一 tag 在多个批次都有作业纸时，
 *  会串到**别的作业**的题目。现在只取当前包内的作业纸。
 *  没有选中包时返回空并给出明确提示（不再静默回退全库）。
 */
const classPackPads = computed(() =>
  packStore.packPadJsons(pad.savedJsons(), classPreviewPackOverride.value || ''))

/** 整班预览的取题来源（当前包）；无包 → 空数组。 */
function classPadJsons(): Array<{ id: string; json: string }> {
  return classPackPads.value.pads.map((x) => ({ id: x.id, json: x.json }))
}

function buildClassInputs(): { inputs: SheetHtmlPadInput[]; unmatched: number; unmatchedNames: string[]; total: number } {
  const { groups, unmatched } = partitionStudentsByTag(
    roster.students, classPadJsons(), classPreviewFallbackId.value)
  const inputs: SheetHtmlPadInput[] = groups.map((g) => ({
    pad: g.pad,
    // D100-T7：参考答案走生效版（版本库置顶/最新版 → 回落 xlsx 列）
    items: expandPadItems(g.pad, (kind) => kbStore.book(kind as KbKind), kbStore.effectiveSolution),
    // D93-fix：按**学号升序**排序（= 教务处点名册顺序）；学号空缺者排末尾、保持稳定。
    // 说明：成绩/雨课堂源常按分数降序，故必须显式按学号重排，才能得到教务处名单顺序。
    students: [...g.students]
      .map((st, i) => ({ st, i }))
      .sort((A, B) => {
        const na = String(A.st.number || '').trim(), nb = String(B.st.number || '').trim()
        const ha = na !== '', hb = nb !== ''
        if (ha && hb) {
          const c = na.localeCompare(nb, undefined, { numeric: true })
          return c !== 0 ? c : A.i - B.i
        }
        if (ha !== hb) return ha ? -1 : 1   // 有学号在前
        return A.i - B.i                    // 都空 → 稳定原序
      })
      .map(({ st }) => ({ name: st.name, number: st.number, class: st.class, tag: st.tag })),
  }))
  return { inputs, unmatched: unmatched.length,
           unmatchedNames: unmatched.map((s) => s.name), total: roster.students.length }
}

/** 预览整班：同一打印模板多页 HTML；同时生成 batch manifest 文本（README/绑定核对）。 */
/** D57-1：按当前开关构建整班 HTML（含答案/水印/页码三开关；与设计页同语义）。 */
/** D94-T2：整班渲染输入 —— 学生→作业纸映射（由 tag 决定），顺序用 roster.students（点名册顺序）。 */
function classOrderResolver(): (stu: SheetHtmlStudent) => { pad: any; items: any[] } | null {
  const { groups } = partitionStudentsByTag(roster.students, classPadJsons(), classPreviewFallbackId.value)
  const padByTag = new Map<string, { pad: any; items: any[] }>()
  const itemsOf = (p: any) => expandPadItems(p, (k) => kbStore.book(k as KbKind), kbStore.effectiveSolution)
  for (const g of groups) {
    const tag = padInferredTag(g.pad.items, g.pad.target_tag) || ''
    if (tag) padByTag.set(tag, { pad: g.pad, items: itemsOf(g.pad) })
  }
  const fallbackPadId = classPreviewFallbackId.value
  return (stu: SheetHtmlStudent) => {
    const tag = String((stu as any).tag || '')
    let hit = padByTag.get(tag)
    if (!hit && fallbackPadId) {
      const fp = groups.find((g) => g.pad.id === fallbackPadId)
      if (fp) hit = { pad: fp.pad, items: itemsOf(fp.pad) }
    }
    return hit || null
  }
}

/** D94-T2：整班预览**按点名册顺序逐人**输出。 */
function buildClassPreviewHtml(): string {
  const { html } = stringifyClassHtml(roster.students as SheetHtmlStudent[], classOrderResolver(), {
    groupName: '',
    includeSolution: classIncludeAnswers.value,
    includeWatermark: classIncludeWatermark.value,
    includePageText: classIncludePageText.value,
    wmAssets: settingsStore.wmAssets,
    wmStyles: settingsStore.wmStyles,
    figAssets: settingsStore.figAssets,
    katex: 'relative',
  })
  return html
}

function previewWholeClass() {
  if (!roster.students.length) { classPreviewMsg.value = '名单为空：先导入/生成带 tag 名单。'; return }
  if (!pad.saved.length) { classPreviewMsg.value = '作业纸清单为空：到「作业纸内容」页保存作业纸后再预览。'; return }
  // D127：整班预览**只出当前作业包内的作业纸**（不再按 tag 从全库反推）
  const previewPack = classPreviewPackOverride.value || packStore.currentId || ''
  if (!previewPack) {
    classPreviewMsg.value = '未选择作业包：请先到「作业纸设计」页选择当前作业包（整班预览只出该包内的作业纸，'
      + '避免同一 tag 串到别的批次）。'
    return
  }
  const pk = classPackPads.value
  if (!pk.pads.length) {
    classPreviewMsg.value = `作业包「${previewPack}」内没有可用的作业纸`
      + (pk.dangling.length ? `（包内引用的 ${pk.dangling.join('、')} 找不到，可能已删除）` : '')
      + '：请先在「作业纸设计」页把作业纸加入该包。'
    return
  }
  previewingClass.value = true
  try {
    const padJsons = classPadJsons()
    const { unmatchedNames, total } = buildClassInputs()
    classPreviewHtml.value = buildClassPreviewHtml()
    classPreviewManifest.value = buildBatchManifest(roster.students, padJsons)
    classPreviewUnmatched.value = unmatchedNames
    const unNames = unmatchedNames
    const unBrief = unNames.length
      ? `；未出页 ${unNames.length} 人（tag 未绑定或未选兜底变体）：${unNames.slice(0, 12).join('、')}${unNames.length > 12 ? ` 等 ${unNames.length} 人` : ''}`
      : ''
    // D93：学号缺失告警（无学号则无法按教务处名单排序）
    const noNum = roster.students.filter((x) => !String(x.number || '').trim()).length
    const numWarn = noNum
      ? `；⚠ ${noNum} 人无学号：整班顺序按学号排序将不完整，请在名单/成绩源补齐「学号」列`
      : ''
    const danglingWarn = pk.dangling.length
      ? `；⚠ 包内引用的 ${pk.dangling.join('、')} 找不到（可能已删除）` : ''
    classPreviewMsg.value = `已按当前作业包「${packStore.currentId}」内的 tag→作业纸绑定生成整班预览（同一打印模板：${total} 名学生 / ${pk.pads.length} 份作业纸映射${unBrief}${danglingWarn}；口径：${classIncludeAnswers.value ? '教师版（含答案）' : '学生版（不含答案）'}${numWarn}）：iframe 内可滚动查看，「🖨 打印」直接出整班文档。`
    showClassPreview.value = true
  } catch (e) {
    classPreviewMsg.value = `整班预览生成失败：${(e as Error).message}`
  } finally {
    previewingClass.value = false
  }
}

/** 打印当前整班 HTML（隐藏 iframe → contentWindow.print，与打印主通道同语义） */
/** D168-T13：整班输出的追溯 sidecar（打印/下载时同步产出）。
 *  教师习惯是"打印 PDF 保存"，PDF 本身零元数据；这份 JSON 记录
 *  「哪个包、哪些作业纸、发给哪些学生、谁什么 tag、用了哪些开关」。 */
/** D244：sidecar 必须与实际整班预览使用**同一套**当前包/tag→作业纸解析；
 *  此前遍历 pad.saved 全库，会把别的作业包的作业纸也写进追溯 JSON。 */
function currentPackSidecarBinding(): {
  pads: Array<{ padId: string; tag: string }>
  padByStudent: Record<string, string>
} {
  const { groups } = partitionStudentsByTag(
    roster.students, classPadJsons(), classPreviewFallbackId.value)
  const pads = groups.map((g) => ({ padId: String(g.pad.id || ''), tag: g.tag || '' }))
  const padByStudent: Record<string, string> = {}
  for (const g of groups) {
    for (const st of g.students) padByStudent[st.name] = String(g.pad.id || '')
  }
  return { pads, padByStudent }
}

function makeClassSidecar(purpose: 'print' | 'download'): SheetSidecar | null {
  if (!roster.students.length) return null
  try {
    const pk = packStore.currentId
      ? { id: packStore.currentId, name: String(packStore.current?.name || '') }
      : { id: '', name: '' }
    const binding = currentPackSidecarBinding()
    return buildSheetSidecar({
      packId: pk.id, packName: pk.name, purpose,
      pads: binding.pads,
      students: roster.students.map((x) => ({
        name: x.name, number: x.number, tag: x.tag })),
      padByStudent: binding.padByStudent,
      options: {
        includeAnswers: classIncludeAnswers.value,
        includeWatermark: classIncludeWatermark.value,
        includePageText: classIncludePageText.value,
      },
    })
  } catch {
    return null
  }
}

/** D225：导出文件名工具——必须带**班级名 + 完整时间戳**。
 *  旧实现只用日期（class-sheet-2026-11-23.json），同一天连续导出多个班级会互相覆盖。
 */
function exportStamp(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`
    + `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/** 文件名里的班级标签（取当前班级名；去掉 Windows 非法字符）。 */
function exportClassLabel(): string {
  const nm = String(roster.activeMeta?.name || '').trim() || 'class'
  return nm.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40) || 'class'
}

/** D226：所有整班输出统一用「前缀-班级-时间戳」基名，HTML 与 JSON 精确配对。 */
function classExportBase(prefix: string): string {
  return `${prefix}-${exportClassLabel()}-${exportStamp()}`
}

/** 写入 sidecar：已连目录则写同目录，否则下载（与 HTML 同批产出）。
 *  D226：传入 htmlName 时 sidecar 与 HTML 同名换 .json；否则用独立 class-sheet 基名。 */
function emitClassSidecar(purpose: 'print' | 'download', htmlName?: string) {
  const sc = makeClassSidecar(purpose)
  if (!sc) return
  const name = sidecarFileName(htmlName || `${classExportBase('class-sheet')}.html`)
  try {
    downloadData(JSON.stringify(sc, null, 1), name, 'application/json')
  } catch { /* 下载失败不阻断打印 */ }
}

function printClassPreview() {
  if (!classPreviewHtml.value) return
  emitClassSidecar('print')          // 先产出 sidecar，再打开打印对话框
  printSheetHtml(classPreviewHtml.value)
}

/** 下载 = 自包含 HTML（KaTeX 内联；资源拉取失败回退同源 relative 版） */
/** D57-1：开关变化时，已打开的预览实时重建（未打开则不动作）。 */
watch([classIncludeAnswers, classIncludeWatermark, classIncludePageText], () => {
  if (!showClassPreview.value || !roster.students.length || !pad.saved.length) return
  try {
    classPreviewHtml.value = buildClassPreviewHtml()
    classPreviewMsg.value = `已按新开关重建整班预览（口径：${classIncludeAnswers.value ? '教师版（含答案）' : '学生版（不含答案）'}）。`
  } catch { /* 保持原预览 */ }
})

async function downloadClassPreviewHtml() {
  if (!classPreviewHtml.value) return
  // D226：成功/回退两条路径共用同一个文件名，避免时间戳跨秒导致 HTML/JSON 对不上。
  const htmlName = `${classExportBase('class-sheet-preview')}.html`
  try {
    // D94-T2：下载同样按点名册顺序；自包含 KaTeX 内联（file:// 离线可开）
    const { fetchSelfContainedKatex } = await import('../lib/sheetHtml')
    const raw = await fetchSelfContainedKatex()
    const { html } = stringifyClassHtml(roster.students as SheetHtmlStudent[], classOrderResolver(), {
      includeSolution: classIncludeAnswers.value,
      includeWatermark: classIncludeWatermark.value,
      includePageText: classIncludePageText.value,
      wmAssets: settingsStore.wmAssets,
      wmStyles: settingsStore.wmStyles,
      figAssets: settingsStore.figAssets,
      katex: 'raw', katexRaw: raw,
    })
    downloadData(html, htmlName, 'text/html')
    emitClassSidecar('download', htmlName)     // D168-T13：与 HTML 同批产出追溯 JSON
  } catch {
    downloadData(classPreviewHtml.value, htmlName, 'text/html')
    emitClassSidecar('download', htmlName)
  }
}

/** 未绑定 tag 的学生提示（预览/引擎 batch 都会跳过这部分人） */
const missingTagWarn = computed(() => {
  if (!roster.students.length || !pad.saved.length) return ''
  const bound = new Set<string>()
  for (const s of pad.saved) {
    try {
      const p = parseTaskpad(JSON.parse(s.json))
      const t = padInferredTag(p.items, p.target_tag)
      if (t) bound.add(t)
    } catch { /* JSON 损坏包忽略 */ }
  }
  const missing = [...new Set(roster.students.map((s) => s.tag).filter((t) => t && !bound.has(t)))]
  if (!missing.length) return ''
  return `⚠ 以下 tag 没有任何作业纸绑定（预览中这些学生页会显示"未匹配变体"占位，引擎 batch 也会跳过）：${missing.map((t) => STUDENT_TAG_LABELS[t] ?? t).join('、')}——去「作业纸内容」页补绑定，或生成 batch 包时指定 --default 兜底。`
})

/** 宽表列数（预览按钮文案用） */
const pageCount = computed(() => roster.students.length)

const warnRatio = computed(() => roster.ratioSum > 1.0001)
const warnRatioOff = computed(() => Math.abs(roster.ratioSum - 1) > 0.0001 && roster.ratioSum <= 1.0001)

/* ---------- D94-T3：按加权成绩排序（仅视图；默认点名册顺序；无成绩者末尾） ---------- */
const overviewSort = ref<'roster' | 'desc' | 'asc'>('roster')
const labelSort = ref<'roster' | 'desc' | 'asc'>('roster')

/** 综合得分（干跑，不落库）：与总览"综合得分*"同口径；无成绩 = null。 */
function compositeScores(): Map<string, number | null> {
  const shadow = roster.students.map((s) => ({ ...s }))
  try { computeScoresFiltered(shadow, scoreSources.value.filter(isIncluded)) } catch { /* noop */ }
  return new Map(shadow.map((s) => [`${s.name}\u0000${s.number}`, s.score]))
}
/** 按 sort 生成索引顺序（保留原索引，供编辑回调）。 */
function sortedIdx<T extends { name: string; number: string }>(arr: T[], sort: 'roster' | 'desc' | 'asc'): number[] {
  const idx = arr.map((_, i) => i)
  if (sort === 'roster') return idx
  const comp = compositeScores()
  const scoreOf = (i: number) => comp.get(`${arr[i].name}\u0000${arr[i].number}`) ?? null
  return idx.slice().sort((a, b) => {
    const sa = scoreOf(a), sb = scoreOf(b)
    const ha = typeof sa === 'number', hb = typeof sb === 'number'
    if (ha && hb) { const d = (sa as number) - (sb as number); return sort === 'desc' ? -d : d }
    if (ha !== hb) return ha ? -1 : 1      // 有成绩者在前
    return a - b                            // 稳定
  })
}

function setTag(stuIdx: number, ev: Event) {
  const val = (ev.target as HTMLSelectElement).value
  roster.setManualTag(roster.students[stuIdx], val)
  void syncSnapshotAfterManualTag(`学生「${roster.students[stuIdx]?.name || ''}」的手动 tag`)
}

/** D94-T3：标签预览显示行（原索引 + 学生），按 labelSort。 */
const labelRows = computed<{ s: (typeof roster.students)[number]; i: number }[]>(() =>
  sortedIdx(roster.students, labelSort.value).map((i) => ({ s: roster.students[i], i })))
const batchNames = ref('')
const batchTag = ref('copy')
const batchCreateIfAbsent = ref(true)
const batchMsg = ref('')

// D40/D53-G1：translation 仅存两处入口——分组比例卡的随机拨给%（setTranslationRatio）+ 标签预览批量打 tag/学生表下拉（手动点名旧卡已删，与批量打 tag 同构）
const translationRatioPct = computed(() =>
  Math.round((roster.ratios.find((r) => r.tag === 'translation')?.ratio ?? 0) * 100)
)

function setTranslationRatio(v: string) {
  const g = roster.ratios.find((r) => r.tag === 'translation')
  if (g) g.ratio = Number(v) / 100 || 0
  roster.touch()
}


function applyBatchTag() {
  const names = batchNames.value.split(/[，,、/；;]+/).map((s2: string) => s2.trim()).filter(Boolean)
  if (!names.length || !batchTag.value) return
  let hit = 0; let added = 0
  for (const nm of names) {
    let idx = roster.students.findIndex((s) => s.name === nm)
    if (idx < 0 && batchCreateIfAbsent.value) {
      roster.addStudent()
      idx = roster.students.length - 1
      roster.students[idx].name = nm
      added++
    }
    if (idx >= 0) {
      // D241：批量打 tag 与逐生下拉/手动改 tag 必须同语义——走 setManualTag 才会置 manualTag，
      // 否则下一次「重算并自动切分」会把手动批量 tag 冲掉，导出 special_tag / 快照
      // 也会丢掉“这是手动覆盖”的信息。
      roster.setManualTag(roster.students[idx], batchTag.value)
      hit++
    }
  }
  roster.touch()
  batchMsg.value = `已给 ${hit} 人打上 ${batchTag.value}（新增 ${added} 人；已记为手动覆盖）`
  void syncSnapshotAfterManualTag(`批量打的 tag（${batchTag.value}）`)
}

function setPunish(stuIdx: number, ev: Event) {
  const stu = roster.students[stuIdx]
  if ((ev.target as HTMLInputElement).checked) {
    roster.setManualTag(stu, 'punish')
    void syncSnapshotAfterManualTag('punish 手动覆盖')
    return
  }
  // D56-I3：取消 punish 仅在"当前 tag 就是 punish"时清空；否则保留学生原有 tag（此前会误清）
  if (stu.tag === 'punish') {
    roster.setManualTag(stu, '')
    void syncSnapshotAfterManualTag('punish 清除')
  } else roster.touch()
}

// punish 快捷勾选：见下面名单表操作说明（tag 选择即覆盖，punish 在下拉中）

function downloadRosterJsonAndXlsx() {
  roster.downloadRosterXlsx()
  roster.downloadRosterJson()
}

async function downloadTaskPackage() {
  try {
    status.value = await roster.downloadTaskPackage()
  } catch (e) {
    status.value = `作业纸导出失败：${(e as Error).message}`
  }
}

/** 与 kb 编辑器共用已连接的 workspace 目录句柄（原地写回 roster/；TODO(阶段4) 换 roster 自己的句柄） */
const dirHandle = computed(() => getKbDirHandle())
const writeHint = fsWriteHint()

async function saveToWorkspace() {
  if (!dirHandle.value) {
    status.value = '未连接 workspace 目录（在「题库编辑器」连接后可原地写回；当前用下载导出即可）。'
    return
  }
  try {
    // D124：目录名用班级名（RosterClass.name），不再从 students[0].class 推断
    const curCls = roster.classes[roster.activeClassId]
    status.value = await roster.saveToDir(dirHandle.value, String(curCls?.name || ''))
  } catch (e) {
    status.value = `写回失败：${(e as Error).message}`
  }
}

const exportDisabled = computed(() => roster.students.length === 0)

/** 导出前统计（显示在按钮下的提示） */
const summaryText = computed(() => {
  if (!roster.students.length) return '名单为空。'
  const parts: string[] = []
  for (const [tag, cnt] of Object.entries(roster.tagCounts)) {
    parts.push(`${STUDENT_TAG_LABELS[tag] ?? tag}：${cnt}`)
  }
  return `共 ${roster.students.length} 人。${parts.join('；')}`
})

const fixedSourceCount = computed(() => roster.sources.filter((s) => isFixedFamily(s.family)).length)
/** 比例合计不含 translation（D24：translation 是独立"随机拨给"，不占 100%）。 */
const nonTranslationRatios = computed(() => roster.ratios.filter((g) => g.tag !== 'translation'))

/** D23 变体编排（绑定面板 + 一键 batch zip）已迁「作业纸内容」页（SheetContentView，
 *  M-A S1 单入口，docs/05-D25）；本页保留指向链接 + VC-3「预览整班」
 *  （S2b：纯前端 HTML overlay，不依赖引擎；编排绑定本身仍单入口在内容页）。 */
</script>

<template>
  <section>
    <!-- D50b 段内锚点导航（与作业纸设计页 D45 同风格） -->
    <div class="roster-topbar">
    <p class="design-anchors">
      <a href="#class-config">班级配置</a> ·
      <a href="#roster-module">① 名单</a> ·
      <a href="#score-module">② 成绩源/总览</a> ·
      <a href="#ratio-module">③ 比例→标签预览</a> ·
      <a href="#output-module">④ 产出</a> ·
      <a href="#class-list">班级清单</a>
    </p>
    <p class="roster-status" v-if="status" :class="{ 'status-fail': rosterFailNotice }">{{ status }}</p>
    <!-- D120：自动写盘结果（保存即落盘到 <ws>/<班级>/roster/roster.xlsx；失败不静默） -->
    <p class="hint" v-if="roster.persistMsg" style="margin:2px 0">
      名单落盘：{{ roster.persistMsg }}
    </p>
    </div>
    <p class="hint" style="margin-top:0">
      名单列自适应（姓名|name、学号|number、班级|class、tag|tag）；成绩源支持<b>格式预设</b>
      （docs/05-D19：固定四类教务/学习通/雨课堂 + custom）；综合得分 = 多源加权归一均值；
      分组比例自动切分 tag；「标签预览」卡随时人工覆盖（special_tag_cfg，D50b 更名）。
      <b>D50b 卡序</b>：班级配置 → ①名单 → ②成绩源+总览 → ③分组比例(含 translation 随机拨给%)→标签预览 → ④产出 → 整班作业纸预览 → 班级清单。
      S2b 预览整合（docs/14 §VC）：名单/成绩导入预览卡 + 成绩源宽表（勾选=分层依据，默认全勾）
      + 整班作业纸预览（纯前端 overlay，不依赖引擎）。
    </p>

    <!-- ============ D49-F2 班级配置栏（班级为中心重设计） ============ -->
    <div class="card" id="class-config">
      <h2>班级配置 <small style="font-weight:400;color:var(--c-muted)">当前工作区 = 载入的班级（docs/13 D49）</small></h2>
      <p>
        <label class="field">班级名称：<input type="text" :value="roster.activeMeta?.name ?? ''" @change="renameCurrent(($event.target as HTMLInputElement).value)" style="width:180px" /></label>
        <label class="field">学期：<input type="text" :value="roster.activeMeta?.term ?? ''" placeholder="2026S1" @change="renameCurrentTerm(($event.target as HTMLInputElement).value)" style="width:110px" /></label>
        <button class="btn" @click="createClassAction">＋新建班级</button>
        <button class="btn primary" style="margin-left:8px" @click="roster.persist(); status = '已保存当前班级'">💾 保存班级</button>
        <span class="hint" style="margin-left:8px">人数 {{ roster.students.length }} · 源 {{ roster.sources.length }} · 产出 {{ roster.activeMeta?.artifacts.length ?? 0 }}</span>
      </p>
      <p class="hint">名单/成绩/标签/产出各模块都作用于当前班级；切换班级用页面底部「班级清单」。数据自动保存在本浏览器（D49 v2 多班级存储，老数据已自动迁入"默认班级"）。</p>
    </div>
    <div class="notice" v-if="!caps.full && caps.browserHint">{{ caps.browserHint }}</div>
    <div class="notice info" v-if="caps.insecure" style="margin-top:6px">
      当前为局域网预览（http://IP，非安全上下文）：导入名单/成绩/题库均可用（文件选择方式）；
      "写回 workspace 目录"不可用——请用下方导出按钮下载文件，教师手动放回 workspace。
      {{ writeHint }}
    </div>
    <!-- ============ D50b ① 名单模块（导入/手动/基本表 + 名单预览） ============ -->
    <div class="card" id="roster-module">
      <h2>名单 <small style="font-weight:400;color:var(--c-muted)">教务点名册 / 姓名列表 / 手动输入（docs/13 D50b：名单模块独立成卡）</small></h2>
      <p>
        <button class="btn primary" @click="importRoster">📥 导入名单 xlsx/xls/csv…</button>
        <button class="btn" style="margin-left:8px" @click="roster.addStudent()">＋手动添加学生</button>
        <button class="btn" style="margin-left:8px" @click="clearAllAction" v-if="roster.students.length">清空全部</button>
        <span class="hint" style="margin-left:8px">当前 {{ roster.students.length }} 人</span>
      </p>
      <p class="hint" v-if="!roster.students.length">尚无学生：导入教务点名册（表头自适应→关键词找表头行两级回退，zjxu 名册/无表头说明文字形态均可读，docs/13 D46-1/E5）或手动添加。</p>
      <div class="table-scroll h320" v-if="roster.students.length">
      <table class="grid">
        <thead>
          <tr><th style="width:140px">姓名</th><th style="width:170px">学号</th><th style="width:170px">班级</th><th style="width:40px"></th></tr>
        </thead>
        <tbody>
          <tr v-for="(s, i) in roster.students" :key="i">
            <td><input v-model="s.name" @change="roster.touch()" /></td>
            <td><input v-model="s.number" @change="roster.touch()" /></td>
            <td><input v-model="s.class" @change="roster.touch()" /></td>
            <td><button class="btn small" @click="roster.removeStudent(i)" title="移除此学生">✕</button></td>
          </tr>
        </tbody>
      </table>
      </div>
      <p class="hint" style="margin-top:6px">
        提示：改名/改学号后，各成绩源按姓名匹配的分数不会自动重映射——改动后请到对应成绩源行点「重解析」并核对列映射。
      </p>
      <details v-if="rosterPreview" style="margin-top:8px">
        <summary style="cursor:pointer;font-size:13px">查看导入文件原文预览（{{ rosterPreview.rowCount }} 行 · 点击展开，表内滚轮查看）</summary>
        <PreviewTableCard
          title="名单原始文件预览"
          :preview="rosterPreview"
          :file-name="rosterPreviewFile"
          tone="ok"
        />
      </details>
    </div>

    <div class="card" id="score-module">
      <h2>成绩源（格式预设 + 任意 xlsx，docs/05-D19）</h2>
      <p class="hint">
        先选<b>格式预设</b>再选文件：固定四类按格式语义自动定位列；custom（自定义）可手动多选列。
        <b>D55-H3 口径</b>：每源可勾选<b>多列</b>，综合得分 = <code>Σ(列原始分 × 列权重) / Σ列权重</code>
        （<b>不做班内最高分归一</b>；单列/等权即原始分；列权重在下方总览表头逐列可调，默认 1）。
        <b>VC-5</b>：取消勾选源/列 = 该源/列不进总览与加权（score excluding）。
      </p>
      <p>
        <label class="field">格式预设：
          <select v-model="presetFamily" style="min-width:230px">
            <option v-for="p in SCORE_FAMILY_PRESETS.filter((x) => x.value !== 'roster')" :key="p.value" :value="p.value">{{ p.label }}</option>
          </select>
        </label>
        <button class="btn primary" style="margin-left:8px" @click="addSource">＋添加成绩源（选 xlsx）</button>
        <button class="btn" style="margin-left:8px" @click="openGradingPicker">
          ＋加入 AI 批阅成绩
        </button>
      </p>

      <!-- D149：选一次作业包 → 作为一列成绩（未批阅/未提交记 0 分） -->
      <div v-if="gradingPicker" class="notice" style="margin:6px 0">
        <p class="hint" style="margin:0 0 4px">
          选择要作为成绩的作业包（该班级下有评阅结果的）：
        </p>
        <p v-if="!gradingPacks.length" class="hint">（该班级还没有任何批阅结果。）</p>
        <p v-for="g in gradingPacks" :key="g.packId" style="margin:2px 0">
          <button class="btn small" @click="pickGradingPack(g)">
            ＋ {{ g.name }}
          </button>
          <span class="hint">{{ g.graded }} 人已评阅{{ g.at ? ' · ' + g.at : '' }}</span>
        </p>
        <button class="btn small" style="margin-top:4px" @click="gradingPicker = false">取消</button>
      </div>
      <p class="hint" :class="{ notice: presetIsFixed }" style="margin-top:2px">
        <template v-if="presetIsFixed">这是固定格式（来自{{ presetFamily === 'rainclass' ? '雨课堂' : presetFamily.startsWith('xuexitong') ? '学习通' : '教务' }}导出）——无需选列，自动按列名语义解析。说明：{{ presetDesc }}</template>
        <template v-else>{{ presetDesc }}</template>
      </p>
      <div v-if="!roster.sources.length" class="notice">尚无成绩源：可只导名单不打 tag（tag 列留空），或添加若干成绩源后「重算并打 tag」。</div>
      <p class="hint" style="margin-top:2px">
        D55-H3：每源可勾选<b>多列</b>（勾选框见各行）——每勾一列即成为总览的一列并参与加权；
        <b>每列权重在总览表头逐列可调</b>（默认 1）。综合 = Σ(原始分×权重)/Σ权重，不做班内最高分归一。
      </p>
      <p v-for="(s, i) in roster.sources" :key="i" class="hint" style="border-bottom:1px dashed var(--c-border);padding:6px 0">
        <label class="field">源名：<input type="text" v-model="s.name" style="width:150px" @change="roster.touch()" /></label>
        <label class="field" :title="scoreFamilyDesc(s.family)">格式预设：
          <select :value="s.family" @change="roster.setSourceFamily(i, (($event.target as HTMLSelectElement).value) as ScoreFamily, null)" style="max-width:190px">
            <option v-for="p in SCORE_FAMILY_PRESETS.filter((x) => x.value !== 'roster')" :key="p.value" :value="p.value">{{ p.label }}</option>
          </select>
        </label>
        <template v-if="isFixedFamily(s.family)">
          <span class="hint" style="color:var(--c-ok)">
            固定格式（来自{{ s.family === 'rainclass' ? '雨课堂' : s.family.startsWith('xuexitong') ? '学习通' : '教务' }}导出）·
            {{ s.family === 'roster' ? '仅接表，不计分' : `分数列：${s.scoreColumn}` }}
            <button class="btn small" style="margin-left:4px" title="用 IndexedDB 原始文件按当前格式预设重新解析（D46-3，免二次选文件；无留存时回退为选文件）" @click="reparseSource(i)">重解析</button>
          </span>
        </template>
        <template v-else>
          <label class="field">分数来源列：
            <select v-model="s.scoreColumn" @change="roster.touch()">
              <option v-for="h in Object.keys(s.rows[0] ?? {})" :key="h" :value="h">{{ h }}</option>
            </select>
          </label>
          <label class="field">姓名列：
            <select v-model="s.nameColumn" @change="roster.touch()">
              <option v-for="h in Object.keys(s.rows[0] ?? {})" :key="h" :value="h">{{ h }}</option>
            </select>
          </label>
        </template>
        <label class="field" v-if="s.family !== 'roster'">权重：<input type="number" v-model.number="s.weight" min="0.1" step="0.1" style="width:70px" @change="roster.touch()" /></label>
        <span class="hint">{{ s.rows.length }} 行 · {{ s.fileName }}<template v-if="s.sheetName"> · sheet={{ s.sheetName }}</template></span>
        <template v-if="(s.allNumericColumns ?? []).length">
          <details v-if="(s.allNumericColumns ?? []).length > 6" style="margin:2px 0">
            <summary style="cursor:pointer;font-size:12px">
              列勾选（共 {{ s.allNumericColumns!.length }} 列，已勾 {{ (s.includedColumns ?? []).length }} 列；点击展开逐列选择）
            </summary>
            <label v-for="c in (s.allNumericColumns ?? [])" :key="c.name" class="field" style="margin-right:8px; font-size:12px"
              :title="`D55-H3：${(s.includedColumns ?? []).some((ic) => ic.name === c.name) ? '已勾选（进总览与加权，权重见总览表头）' : '未勾选（不出现在总览）'}`">
              <input type="checkbox"
                :checked="(s.includedColumns ?? []).some((ic) => ic.name === c.name)"
                @change="colToggleMsg(i, c.name)" />
              {{ c.name }}
            </label>
          </details>
          <template v-else>
            <label v-for="c in (s.allNumericColumns ?? [])" :key="c.name" class="field" style="margin-right:8px"
              :title="`D55-H3：${(s.includedColumns ?? []).some((ic) => ic.name === c.name) ? '已勾选（进总览与加权，权重见总览表头）' : '未勾选（不出现在总览）'}`">
              <input type="checkbox"
                :checked="(s.includedColumns ?? []).some((ic) => ic.name === c.name)"
                @change="colToggleMsg(i, c.name)" />
              {{ c.name }}
            </label>
          </template>
        </template>
        <span v-else class="hint">（旧数据源：点「重解析」一次即可启用多列勾选与逐列权重）</span>
        <button class="btn small" style="margin-left:4px" title="D46-3：用留存原始文件即时重建解析预览（表头+前3行+定位说明）" @click="previewSourceRow(i)">👁 预览</button>
        <select v-if="sheetChoices[i]" style="margin-left:4px" :value="s.sheetName" @change="switchSourceSheet(i, $event)"
          title="B1：该源原始文件含多张 sheet——切换后按当前格式预设重新解析">
          <option v-for="n in sheetChoices[i]" :key="n" :value="n">{{ n }}</option>
        </select>
        <button v-else class="btn small" style="margin-left:4px" title="B1：多 sheet 文件切换数据表（需原始文件留存；单 sheet/无留存时给出提示）" @click="toggleSheetPicker(i)">⇄ sheet</button>
        <button class="btn small" style="margin-left:4px" @click="roster.removeSource(i)">移除</button>
      </p>
      <PreviewTableCard
        v-if="sourceRowPreview"
        title="成绩源解析预览（D47 全文件模式：可滚动到最大 500 行；sheet 切换见 ⇄）"
        :preview="sourceRowPreview"
        :file-name="sourceRowPreviewFile"
        tone="ok"
      />
      <p class="hint" v-if="fixedSourceCount">已按固定格式解析的成绩源 ×{{ fixedSourceCount }}（score_sources[].family 将随作业纸导出，与 engine CLI <code>--score family:file[:col[:weight]]</code> 同口径）。</p>
      <p class="hint" v-if="scoreSources.length">{{ checkedSummary }}</p>
      <p class="hint" v-if="scoreSources.length">{{ wideHint }}</p>
    </div>

    <div class="card" id="wide-table" :class="{ 'wide-flash': wideFlash }" v-if="scoreSources.length">
      <div class="notice" v-if="!roster.students.length" style="border-color:#c9a227;color:#7a5c00">
        ⚠ 名单尚未导入（总览无行可显示）——请点上方「导入名单 xlsx…」导入教务点名册/姓名列表（docs/13 D48 单写路径：
        无论从哪个入口导入，名单都会写入）。
      </div>
      <h2>全部成绩总览（D46-4：每生一行 × 各源分数列 × 综合得分 · 勾选 = 是否参与综合）</h2>
      <p style="display:flex; gap:6px; align-items:center; flex-wrap:wrap; margin:0 0 6px">
        <span class="hint" style="margin:0">显示顺序：</span>
        <button class="btn small" :class="{ primary: overviewSort === 'roster' }" @click="overviewSort = 'roster'">点名册顺序</button>
        <button class="btn small" :class="{ primary: overviewSort === 'desc' }" @click="overviewSort = 'desc'">加权成绩 ↓ 降序</button>
        <button class="btn small" :class="{ primary: overviewSort === 'asc' }" @click="overviewSort = 'asc'">加权成绩 ↑ 升序</button>
        <span class="hint" style="margin:0">（仅影响显示，不改名单顺序；无成绩者排末尾）</span>
      </p>
      <p class="notice info" style="margin:0 0 6px">
        <b>综合得分算法（D55-H3 拍板）</b>：<code>综合 = Σ(列原始分 × 列权重) / Σ列权重</code> ——
        只统计「已勾选」的列；<b>不做班内最高分归一</b>；单列（或全权重=1）时即该列原始分。
        与引擎 <code>assist roster tag</code>（merge_scores 原始分加权平均）同口径；列权重在每列表头可调（默认 1）。
      </p>
      <p class="hint">
        每行 = 一名学生，每列 = 一个已添加成绩源（<b>分数列</b>）+ 末列<b>综合得分</b>（随勾选即时重算预览，
        正式写入需点「重算并打 tag」）；可横向滚动。
        每列<b>默认勾选 ✅</b>（includeInAggregation=true，等价"此列作为分层依据"多选叠加）；
        取消勾选的源<b>被排除出综合得分</b>（score excluding，重算时跳过），其分数值仍灰显可见（排除≠删除）；
        roster 接表源仅接表不计分（列头"—"不可勾）。
      </p>
      <div style="overflow:auto; max-height:420px; border:1px solid var(--c-border); border-radius:8px">
        <table class="grid score-wide-table">
          <thead>
            <tr>
              <th class="sticky-col">姓名</th>
              <th class="sticky-col">学号</th>
              <th v-for="h in wideHeaders" :key="h.si + '-' + h.ci" :title="h.title" :class="{ 'col-excluded': h.excluded }">
                <div class="col-head">
                  <label class="inc" v-if="!h.excluded && h.col"
                    :title="h.included ? '取消勾选：该列不进总览/加权' : '勾选：该列进入总览与加权'">
                    <input type="checkbox" :checked="h.included" @change="toggleColumnInclude(h.si, h.col!.name, ($event.target as HTMLInputElement).checked)" />✅
                  </label>
                  <span v-else title="教务点名册仅接表不计分（不可勾选）" style="color:var(--c-muted)">—</span>
                  <span class="col-name">{{ h.label }}</span>
                  <label v-if="!h.excluded && h.col" class="field" style="margin:2px 0; font-size:11px"
                    title="D55-H3：该列权重（默认 1；综合分 = Σ原始分×权重 / Σ权重）">
                    权重
                    <input type="number" min="0" step="0.1" style="width:52px"
                      :value="h.col!.weight ?? 1"
                      @change="setColumnWeight(h.si, h.col!.name, ($event.target as HTMLInputElement).value)" />
                  </label>
                  <button class="btn small" style="margin-top:2px" :disabled="h.excluded || !h.col || !roster.students.length"
                    title="D55-H3：按该列原始分单独切分打 tag（一列即排，其余列/源不参与）"
                    @click="tagBySingleColumn(h.si, h.col ? h.col.name : undefined)">按此列切分</button>
                </div>
              </th>
              <th class="composite-col" title="D46-4：按当前勾选源加权即时预览（未点「重算并打 tag」前不写库）">综合得分*</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in orderedWideRows" :key="row.name + '\u0000' + row.number">
              <td class="sticky-col">{{ row.name || '（未命名）' }}</td>
              <td class="sticky-col">{{ row.number || '—' }}</td>
              <td v-for="(c, j) in row.cells" :key="j" :class="{ 'muted-cell': c === '' }"
                :title="c === '' ? '该源无此生分数（重算时跳过该源）' : ''">
                <span :class="{ 'excluded-val': !wideHeaders[j].included }">{{ c === '' ? '—' : c }}</span>
              </td>
              <td class="composite-col" :title="row.composite === '' ? '勾选集合为空或该生无任何勾选源分数' : '综合得分预览（点「重算并打 tag」正式写入并切分）'">{{ row.composite || '—' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="hint" :class="{ notice: checkedSummary.includes('已排除') }" style="margin-top:6px">{{ checkedSummary }}</p>
      <p class="hint">
        * 综合得分列为<b>预览口径</b>（随勾选即时重算，不写库；点「重算并打 tag」正式生效）。
        <button class="btn small" style="margin-left:6px" :disabled="!roster.students.length"
          title="D46-4：全部成绩总览导出 xlsx（名单+各源分数列[未勾选列保留并标注]+tag/punish/综合分）"
          @click="exportOverviewXlsx">⬇ 导出总览 xlsx</button>
        <span class="hint" v-if="overviewMsg" style="margin-left:8px">{{ overviewMsg }}</span>
      </p>
      <p class="hint">
        「按此列切分」= 只用该源计算综合得分并按比例自动打 tag（<b>一列即排</b>）；
        「重算综合得分并自动切分打 tag」（下方分组比例卡）= 按<b>当前勾选集合</b>加权重算（多列加权语义：权重/权重和）。
        两者均不清除手动覆盖与 punish。
      </p>
    </div>

    <div class="card" id="ratio-module">
      <h2>分组比例 + 自动切分打 tag</h2>
      <p class="hint">
        2603 默认比例模板可改（punish 不参与比例，仅手动勾选覆盖；docs/05-D17/D18）。
        切分：不含 translation 的比例合计 ≤100% 之间依次切档（_translation 不参与_，等价 _legacy）；
        translation 沿用 _legacy 的"随机散布"语义。已手动覆盖的学生不参与切分且不被覆盖。
      </p>
      <p>
        <label class="field" v-for="g in nonTranslationRatios" :key="g.tag">
          {{ STUDENT_TAG_LABELS[g.tag] ?? g.tag }}
          <input type="number" :value="Math.round(g.ratio * 100)" min="0" max="100" step="1" style="width:60px"
            @change="(e) => { g.ratio = Number((e.target as HTMLInputElement).value) / 100 || 0; roster.touch(); }" />%
        </label>
        <span class="hint" :class="{ notice: warnRatio }">
          合计（不含 translation）{{ (roster.ratioSum * 100).toFixed(1) }}%
          <template v-if="warnRatio">（&gt;100%：余数为负，按名单实际人数封顶切分）</template>
          <template v-else-if="warnRatioOff">（&lt;100%：剩余学生补到最后一个非 translation 档）</template>
        </span>
      </p>
      <p>
        <label class="field" title="D50b：translation 独立随机拨给比例（不占上行合计，docs/05-D24）">
          <b>translation（随机拨给，独立）</b>
          <input type="number" :value="Math.round(translationRatioPct)" min="0" max="100" step="1" style="width:60px"
            @change="setTranslationRatio(($event.target as HTMLInputElement).value)" />%
        </label>
        <span class="hint">其他档合计 {{ (roster.ratioSum * 100).toFixed(1) }}% + translation {{ Math.round(translationRatioPct) }}%（translation 随机散布、与档位切分正交）</span>
      </p>
      <!-- D170-T8：三个控件同一行，顺序 = 重算 → 关联 → 写回（先算、再绑定、最后落盘） -->
      <p style="display:flex; gap:8px; align-items:center; flex-wrap:wrap">
        <button class="btn primary" @click="recompute">⚙ 重算综合得分并自动切分打 tag（调比例后必点）</button>
        <label class="field" title="D168：选中作业包后立即把本次 tag 结果冻结成该包的「学生→tag」快照；批阅与统计都以快照为准（保证历史可复现）">
          关联作业包
          <select v-model="snapshotPackId" style="min-width:180px"
                  @change="onSnapshotPackChange">
            <option value="">（不关联，只更新班级名单）</option>
            <option v-for="p in snapshotPackOptions" :key="p.id" :value="p.id">
              {{ p.name }}{{ p.id === packStore.currentId ? '（当前作业纸包）' : '' }}
            </option>
          </select>
        </label>
        <button v-if="snapshotPackId" class="btn" :disabled="snapshotBusy"
                title="用当前名单覆盖该包的 roster-tags 快照（会先存历史副本；已批阅的包慎用）"
                @click="refreshSnapshot">🔄 刷新快照</button>
        <button class="btn" :disabled="exportDisabled" @click="saveToWorkspace" v-if="dirHandle">💾 写回 workspace roster/</button>
      </p>
      <p v-if="snapshotPackId && !snapshotPackIsCurrent" class="hint" style="margin:0 0 4px;color:#b45309">
        ⚠ 当前快照关联包「{{ snapshotPackId }}」不是作业纸设计当前包「{{ packStore.currentId || '（未选择）' }}」。
        刷新快照前请确认不是误选；默认建议使用当前作业纸包。
      </p>
      <p v-if="snapshotMsg || snapshotBusy" class="hint" style="margin:0 0 4px">
        <span v-if="snapshotBusy">正在冻结快照…</span>
        <span v-else>{{ snapshotMsg }}</span>
      </p>
      <p class="hint" v-if="dirHandle && writeHint">{{ writeHint }}</p>
      <p class="hint">{{ summaryText }}</p>
    </div>

    <PreviewTableCard
      title="名单预览（表头 + 前 3 行 + 列映射，VC-4）"
      :preview="rosterPreview"
      :file-name="rosterPreviewFile"
      tone="ok"
    />

    <!-- ============ D50b ③ 标签预览（分布统计 + 每生 tag/punish + 批量打 tag） ============ -->
    <div class="card" id="tag-preview">
      <h2>标签预览 <small style="font-weight:400;color:var(--c-muted)">比例切分结果 + 手动覆盖（special_tag_cfg；docs/13 D50b：原"特殊标签"卡更名）</small></h2>
      <p style="display:flex; gap:6px; align-items:center; flex-wrap:wrap; margin:0 0 6px">
        <span class="hint" style="margin:0">显示顺序：</span>
        <button class="btn small" :class="{ primary: labelSort === 'roster' }" @click="labelSort = 'roster'">点名册顺序</button>
        <button class="btn small" :class="{ primary: labelSort === 'desc' }" @click="labelSort = 'desc'">加权成绩 ↓ 降序</button>
        <button class="btn small" :class="{ primary: labelSort === 'asc' }" @click="labelSort = 'asc'">加权成绩 ↑ 升序</button>
      </p>
      <p class="hint">调整任何比例 → 在上方「分组比例」卡点「重算并自动切分打 tag」→ 本预览即时变化。手动改 tag = special_tag 覆盖（重算不被冲掉）。</p>
      <p class="hint" v-if="roster.students.length">
        分布：<code v-for="(n, t) in roster.tagCounts" :key="t" style="margin-right:6px">{{ STUDENT_TAG_LABELS[t] ?? t }}×{{ n }}</code>
        <span class="hint">未打 {{ roster.students.filter((x) => !x.tag).length }} 人</span>
      </p>
      <p class="hint" v-else>名单为空时本卡无内容。</p>
      <p>
        <label class="field">批量打 tag：姓名（逗号/顿号分隔多个学生）
          <input type="text" v-model="batchNames" placeholder="学生A, 学生B, 学生C" style="width:min(420px, 60%)" />
        </label>
        <label class="field">tag：
          <select v-model="batchTag" title="批量打 tag（punish 请用每生行内勾选框）">
            <option v-for="t2 in STUDENT_TAGS.filter((x) => x !== 'punish')" :key="t2" :value="t2">{{ STUDENT_TAG_LABELS[t2] ?? t2 }}</option>
          </select>
        </label>
        <label class="field" style="white-space:nowrap"><input type="checkbox" v-model="batchCreateIfAbsent" /> 缺失者自动新增</label>
        <button class="btn" style="margin-left:8px" @click="applyBatchTag" :disabled="!batchNames.trim()">应用到多个学生</button>
        <span class="hint" v-if="batchMsg"> {{ batchMsg }}</span>
      </p>
      <details open v-if="roster.students.length" style="margin-top:6px">
      <summary style="cursor:pointer;font-size:13px">每生 tag / punish 一览（{{ roster.students.length }} 人 · 点击折叠，表内滚轮查看）</summary>
      <div class="table-scroll h360">
      <table class="grid" style="font-size:12px">
        <thead>
          <tr><th>姓名</th><th>学号</th><th>tag（下拉=手动覆盖）</th><th style="width:70px">punish</th></tr>
        </thead>
        <tbody>
          <tr v-for="({ s, i }) in labelRows" :key="i">
            <td>{{ s.name || '（未命名）' }}</td>
            <td>{{ s.number || '—' }}</td>
            <td>
              <select :value="s.tag" @change="setTag(i, $event)" title="tag 下拉=手动覆盖（punish 请用右侧勾选框）">
                <option value="">（未打）</option>
                <option v-for="t in STUDENT_TAGS.filter((x) => x !== 'punish')" :key="t" :value="t">{{ STUDENT_TAG_LABELS[t] ?? t }}</option>
              </select>
            </td>
            <td style="text-align:center"><input type="checkbox" :checked="s.punish" @change="setPunish(i, $event)" title="punish：期末补作业统一题集（不参与比例）" /></td>
          </tr>
        </tbody>
      </table>
      </div>
      </details>
    </div>
    <div class="notice" v-if="!caps.full && caps.browserHint">{{ caps.browserHint }}</div>
    <div class="notice info" v-if="caps.insecure" style="margin-top:6px">
      当前为局域网预览（http://IP，非安全上下文）：导入名单/成绩/题库均可用（文件选择方式）；
      "写回 workspace 目录"不可用——请用下方导出按钮下载文件，教师手动放回 workspace。
      {{ writeHint }}
    </div>

    <div class="card" id="output-module">
      <h2>产出 <small style="font-weight:400;color:var(--c-muted)">名单带 tag → 引擎可直接用（docs/13 D50b ④产出段）</small></h2>
      <p class="hint">
        roster.xlsx 列 = name/number/class/tag（恒英文值），<code>uv run assist sheet make &lt;task&gt; --roster roster.xlsx</code> 直接可用；
        roster.json 供 CLI/AI；作业纸 zip 内含 roster.xlsx + roster.json + task-package.json
        （group_cfg + special_tag_cfg + punish + score_sources[].family，docs/05-D19）+ 附带切分规则说明 md。
        <b>D49-F4</b>：本卡 = 当前班级的产出集中入口（导出即登记进班级产出簿，见下方清单/班级清单栏）；
        整班分层作业纸的 batch 交付包在「作业纸设计→内容/变体绑定」卡生成（也会登记）。
        FSA 已连接 workspace 时：导出走 <code>classes/&lt;班级&gt;/roster/</code> 原地写回（产出簿记 fsa-write 路径）。
      </p>
      <p>
        <button class="btn primary" :disabled="exportDisabled" @click="downloadRosterJsonAndXlsx">导出 tag 名单（xlsx + JSON）</button>
        <button class="btn" style="margin-left:8px" :disabled="exportDisabled" @click="downloadTaskPackage">下载作业纸（zip，附带说明）</button>
      </p>
      <p class="hint" :style="{ marginTop: '4px' }">
        punish 名单（期末补交统一题集，不按层）：
        <template v-if="roster.tagCounts.punish">
          <code>{{ roster.students.filter((s) => s.tag === 'punish').map((s) => s.name).join('、') }}</code>
        </template>
        <template v-else>（未勾选）</template>
      </p>
      <p class="hint" v-if="caps.insecure">LAN 预览提示：导出为浏览器下载，教师手动放回 workspace 的 <code>classes/&lt;班级&gt;/roster/</code> 即可（写回目录能力需本机 localhost/https 打开）。</p>
    </div>
    <div class="card">
      <h2>整班作业纸预览（VC-3：按 tag→作业纸映射，同一打印模板 · 全站唯一整班预览入口）</h2>
      <p class="hint">
        变体编排绑定（tag→作业纸 target_tag）在「作业纸内容」页维护（单入口，D25）；
        本卡 = **整班分层预览/打印的唯一入口**（docs/13 D43-6 域分层：作业纸设计页只做模板级预览）。
        渲染与 CLI <code>assist sheet html</code> <b>同一模板</b>（lib/sheetHtml.ts）：名单里所有人按其 tag
        领到对应变体（引擎 batch 同口径）， KaTeX 同源渲染（离线也可）。
      </p>
      <p class="hint" style="margin:4px 0">
        <b>D127 · 取题来源</b>：整班预览<b>跟随当前选中的作业包</b> ——
        <template v-if="packStore.currentId">
          当前包：<code>{{ packStore.currentId }}</code>
          （{{ classPackPads.pads.length }} 张作业纸<template v-if="classPackPads.dangling.length">，
          ⚠ {{ classPackPads.dangling.length }} 个引用找不到</template>）
        </template>
        <template v-else>
          <b style="color:#b91c1c">尚未选择作业包</b>——请到「作业纸设计」页选择/新建作业包后再预览
          （只出当前包内的作业纸，避免同一 tag 串到别的批次）。
        </template>
      </p>
      <p>
        <label class="field" title="D57-1：不勾=学生版（预览/打印/下载均不含『参考答案：』行）；勾选=教师版">
          <input type="checkbox" v-model="classIncludeAnswers" /> 显示参考答案
        </label>
        <label class="field" title="D57-1：整班输出的水印图层开关（默认勾选=现状）">
          <input type="checkbox" v-model="classIncludeWatermark" /> 显示水印图层
        </label>
        <label class="field" title="D57-1：整班输出的页码大字开关（默认勾选=现状）">
          <input type="checkbox" v-model="classIncludePageText" /> 显示页码大字
        </label>
        <span class="hint">当前口径：{{ classIncludeAnswers ? '教师版（含答案）' : '学生版（不含答案）' }}</span>
      </p>
      <p>
        <button class="btn primary" :disabled="previewingClass || !roster.students.length || !pad.saved.length" @click="previewWholeClass">👁 预览整班（{{ roster.students.length }} 名学生 × {{ pad.saved.length }} 份作业纸映射）</button>
        <button class="btn" style="margin-left:8px" :disabled="!classPreviewHtml" @click="printClassPreview">🖨 打印整班</button>
        <button class="btn" style="margin-left:8px" :disabled="!classPreviewHtml" @click="downloadClassPreviewHtml">⬇ 下载 HTML（自包含）</button>
        <span class="hint" v-if="!pad.saved.length">（作业纸清单为空：没有可映射的作业纸；先去内容页保存）.</span>
        <span class="hint" v-else-if="!pageCount">（名单为空，先导入名单。）</span>
      </p>
      <p class="hint" v-if="pad.saved.length">
        兜底变体（--default 语义，预览用）：
        <select v-model="classPreviewFallbackId" style="max-width:220px">
          <option value="">（不兜底：未覆盖 tag 的学生不出页，见 manifest 与提示）</option>
          <option v-for="sv in pad.saved" :key="sv.id" :value="sv.id">{{ sv.id }}</option>
        </select>
      </p>
      <p class="hint notice warning" v-if="missingTagWarn">{{ missingTagWarn }}</p>
      <p class="hint" v-if="classPreviewMsg">{{ classPreviewMsg }}</p>
      <details open v-if="classPreviewManifest" style="margin:6px 0">
        <summary style="cursor:pointer; font-size:13px">manifest（README：tag→包绑定核对，无引擎可用）</summary>
        <pre class="hint" style="white-space:pre-wrap; font-size:11px; background:var(--c-bg,#f7f7f9); padding:8px; border-radius:6px"><code>{{ classPreviewManifest }}</code></pre>
      </details>
      <iframe v-if="showClassPreview && classPreviewHtml"
        class="class-overlay-frame"
        :srcdoc="classPreviewHtml"
        aria-label="整班作业纸预览：Tab 聚焦后可用方向键滚动"
        tabindex="0"
        title="整班作业纸预览"
        sandbox="allow-same-origin allow-scripts"
      ></iframe>
    </div>

      <!-- ============ D49-F2 班级清单栏（汇总 + 载入/删除） ============ -->
    <div class="card" id="class-list">
      <h2>班级清单 <small style="font-weight:400;color:var(--c-muted)">已添加班级汇总 · 载入/删除（docs/13 D49）</small></h2>
      <p class="hint">新学年归档旧班级、或删除误操作的班级；载入后上方所有模块切换为该班级的工作区。</p>
      <table class="grid" v-if="roster.classList.length" style="font-size:12px">
        <thead>
          <tr><th>班级</th><th>学期</th><th>人数</th><th>tag 分布</th><th>成绩源</th><th>状态</th><th>最近产出</th><th>更新时间</th><th style="width:120px">操作</th></tr>
        </thead>
        <tbody>
          <tr v-for="c in roster.classList" :key="c.id" :style="c.id === roster.activeClassId ? 'background:var(--c-primary-soft)' : ''">
            <td><b>{{ c.name }}</b><span class="hint" v-if="c.id === roster.activeClassId">（当前）</span></td>
            <td>{{ c.term || '—' }}</td>
            <td style="text-align:center">{{ c.studentsCount }}</td>
            <td style="font-size:11px">{{ Object.entries(rosterTagCountsOf(c.id)).map(([t, n]) => `${t}×${n}`).join('，') || '—' }}</td>
            <td style="text-align:center">{{ c.sourceCount }}</td>
            <td>{{ c.status }}</td>
            <td style="font-size:11px; max-width:180px; word-break:break-all">{{ c.artifacts[0] ? `${c.artifacts[0].name}（${new Date(c.artifacts[0].at).toLocaleDateString()}）` : '—' }}</td>
            <td>{{ new Date(c.updatedAt).toLocaleDateString() }}</td>
            <td style="white-space:nowrap">
              <button class="btn small" :disabled="c.id === roster.activeClassId" @click="loadClassAction(c.id)">载入</button>
              <button class="btn small" style="margin-left:4px" :disabled="roster.classList.length <= 1" @click="deleteClassAction(c.id, c.name)">删除</button>
            </td>
          </tr>
        </tbody>
      </table>
      <p class="hint" v-else>尚无班级。</p>
      <p class="hint" v-if="roster.activeMeta?.artifacts.length">
        当前班级产出登记：<code v-for="a in roster.activeMeta.artifacts.slice(0, 5)" :key="a.name + a.at" style="display:inline-block;margin:1px 4px 1px 0">{{ a.name }}（{{ a.kind }}）</code>
      </p>
    </div>
</section>
</template>

<style scoped>
/* VC-5 宽表：粘性首列 + 横向滚动（外层 overflow:auto 已在模板内联设置） */
/* D46-2：导入成功后宽表卡高亮 flash（所见即所导） */
.wide-flash { animation: wideflash 1.6s ease-out 1; }
@keyframes wideflash {
  0% { box-shadow: 0 0 0 3px rgba(36, 86, 196, 0.55); }
  100% { box-shadow: 0 0 0 0 rgba(36, 86, 196, 0); }
}
.score-wide-table { min-width: max-content; }
.score-wide-table th, .score-wide-table td { text-align: left; }
.score-wide-table th.sticky-col, .score-wide-table td.sticky-col {
  position: sticky; left: 0; background: var(--c-card);
  border-right: 1px solid var(--c-border); z-index: 1;
}
.score-wide-table th.sticky-col { background: var(--c-primary-soft); }
/* D46-4：综合得分列高亮（预览口径） */
.score-wide-table th.composite-col, .score-wide-table td.composite-col {
  background: #fff7df; font-weight: 700; min-width: 84px; text-align: center;
}
.score-wide-table .col-head { display: flex; flex-direction: column; gap: 2px; min-width: 130px; }
.score-wide-table .col-head .inc { display: flex; align-items: center; gap: 4px; font-size: 12px; cursor: pointer; }
.score-wide-table .col-head .col-name { font-size: 12px; word-break: break-all; }
.score-wide-table th.col-excluded { color: var(--c-muted); }
.score-wide-table td.muted-cell { color: var(--c-muted); }
.score-wide-table td .excluded-val { color: var(--c-muted); text-decoration: line-through; }
/* VC-3 整班预览 iframe：多页 overlay 的可视容器（可滚动，页块自身 A4 尺寸） */
.class-overlay-frame { width: 100%; height: 560px; border: 1px solid var(--c-border); border-radius: 8px; background: white; }
.hint.warning { color: var(--c-warn-text); }
</style>
