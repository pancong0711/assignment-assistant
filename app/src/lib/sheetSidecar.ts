/** sheetSidecar.ts — D168-T13：整班作业纸输出（打印/下载）的**追溯 sidecar**。
 *
 *  教师使用习惯（docs/112-D168 §3.3）：
 *  > 预览整班的作业纸之后打印 PDF 保存了，而不是生成 batch 或 json 文件，
 *  > 这样一些信息就有可能丢失。
 *
 *  问题：打印出来的 PDF 是**零元数据**的——事后无法回答
 *  "这份 PDF 对应哪个作业包 / 发给哪些学生 / 谁什么 tag"。
 *
 *  解决：打印或下载时，同目录/同批产出一个 `*.json`（sidecar），记录：
 *    - 哪个作业包、哪些作业纸（padId + tag）
 *    - 学生名单与其 tag（与 D168 roster-tags 快照同口径）
 *    - 输出开关（含答案/水印/页码大字）
 *    - 生成时间
 *
 *  注意：sidecar **只描述**"这次输出了什么"，不改任何生效数据。
 */

export interface SidecarStudent {
  name: string
  number?: string
  tag?: string
  padId?: string
}

export interface SheetSidecar {
  version: 1
  kind: 'class-sheet-output'
  generatedAt: string
  /** 作业包 id（有当前包时） */
  packId: string
  packName?: string
  /** 输出用途：print = 浏览器打印；download = 下载 HTML */
  purpose: 'print' | 'download'
  /** 涉及哪些作业纸：padId → tag */
  pads: Array<{ padId: string; tag: string }>
  /** 学生 → tag（+ 命中的作业纸） */
  students: SidecarStudent[]
  /** 打印/导出开关（便于事后复现同一版式） */
  options: {
    includeAnswers: boolean
    includeWatermark: boolean
    includePageText: boolean
  }
  /** 未绑定 tag 的学生（预览会跳过他们） */
  unboundTags: string[]
  counts: { students: number; pads: number }
}

/** 生成 sidecar 内容（纯函数，便于单测）。 */
export function buildSheetSidecar(input: {
  packId?: string
  packName?: string
  purpose: 'print' | 'download'
  pads: Array<{ padId: string; tag: string }>
  students: Array<{ name: string; number?: string; tag?: string }>
  /** 学生名 → 命中的 padId（由 tag→pad 绑定推出；无绑定时可缺省） */
  padByStudent?: Record<string, string>
  options: { includeAnswers: boolean; includeWatermark: boolean; includePageText: boolean }
  now?: Date
}): SheetSidecar {
  const now = input.now || new Date()
  const tagToPad = new Map<string, string>()
  for (const p of input.pads) {
    if (p.tag) tagToPad.set(p.tag, p.padId)
  }
  const students: SidecarStudent[] = input.students.map((s) => ({
    name: s.name,
    ...(s.number ? { number: s.number } : {}),
    ...(s.tag ? { tag: s.tag } : {}),
    ...(input.padByStudent?.[s.name]
      ? { padId: input.padByStudent[s.name] }
      : (s.tag && tagToPad.has(s.tag) ? { padId: tagToPad.get(s.tag) } : {})),
  }))
  const boundTags = new Set(input.pads.map((p) => p.tag).filter(Boolean))
  const unbound = [...new Set(
    input.students.map((s) => s.tag || '').filter((t) => t && !boundTags.has(t)),
  )].sort()
  return {
    version: 1,
    kind: 'class-sheet-output',
    generatedAt: now.toISOString(),
    packId: input.packId || '',
    ...(input.packName ? { packName: input.packName } : {}),
    purpose: input.purpose,
    pads: input.pads.map((p) => ({ padId: p.padId, tag: p.tag })),
    students,
    options: { ...input.options },
    unboundTags: unbound,
    counts: { students: students.length, pads: input.pads.length },
  }
}

/** 文件名：与 HTML 同名、换 .json 后缀（便于配对查找）。 */
export function sidecarFileName(htmlName: string): string {
  return htmlName.replace(/\.html?$/i, '') + '.json'
}

/** D245：从下载的 sidecar 文件恢复为可核对对象；只做结构校验，不信任任意 JSON。 */
export function parseSheetSidecar(raw: unknown): SheetSidecar {
  const o = raw as Partial<SheetSidecar> | null
  if (!o || typeof o !== 'object' || o.kind !== 'class-sheet-output'
      || o.version !== 1 || !Array.isArray(o.students) || !Array.isArray(o.pads)) {
    throw new Error('不是有效的整班输出 sidecar（需要 kind=class-sheet-output/version=1）')
  }
  return {
    version: 1,
    kind: 'class-sheet-output',
    generatedAt: String(o.generatedAt || ''),
    packId: String(o.packId || ''),
    ...(o.packName ? { packName: String(o.packName) } : {}),
    purpose: o.purpose === 'download' ? 'download' : 'print',
    pads: o.pads.map((p) => ({ padId: String(p?.padId || ''), tag: String(p?.tag || '') })),
    students: o.students.map((s) => ({
      name: String(s?.name || ''),
      ...(s?.number ? { number: String(s.number) } : {}),
      ...(s?.tag ? { tag: String(s.tag) } : {}),
      ...(s?.padId ? { padId: String(s.padId) } : {}),
    })).filter((s) => s.name),
    options: {
      includeAnswers: !!o.options?.includeAnswers,
      includeWatermark: !!o.options?.includeWatermark,
      includePageText: !!o.options?.includePageText,
    },
    unboundTags: Array.isArray(o.unboundTags) ? o.unboundTags.map(String) : [],
    counts: { students: Number(o.counts?.students || 0), pads: Number(o.counts?.pads || 0) },
  }
}

export interface SidecarAuditRow {
  auditTag?: string
  auditPadId?: string
  rosterTag?: string
  currentRosterTag?: string
}

export interface SidecarCompareRow {
  name: string
  number?: string
  printedTag: string
  currentTag: string
  auditTag?: string
  printedPadId?: string
  auditPadId?: string
  issues: Array<'missing-current' | 'tag-changed-current' | 'tag-changed-snapshot' | 'pad-conflict'>
}

export interface SidecarCompareResult {
  packMismatch: boolean
  sidecarPackId: string
  currentPackId: string
  checked: number
  counts: { missingCurrent: number; tagChangedCurrent: number
            tagChangedSnapshot: number; padConflict: number; clean: number }
  rows: SidecarCompareRow[]
  unboundTags: string[]
}

/** D245：把「当时打印的 sidecar」与当前 roster / 当前 tag 审计结果自动对照。
 *  只读、不改任何数据；调用方负责把 rows 中非 clean 项展示给教师。 */
export function compareSheetSidecar(input: {
  sidecar: SheetSidecar
  currentPackId?: string
  rosterStudents: Array<{ name: string; number?: string; tag?: string }>
  auditRows?: Record<string, SidecarAuditRow>
}): SidecarCompareResult {
  const byNumber = new Map<string, { name: string; number?: string; tag?: string }>()
  const byName = new Map<string, { name: string; number?: string; tag?: string }>()
  for (const s of input.rosterStudents) {
    byName.set(String(s.name || ''), s)
    if (String(s.number || '').trim()) byNumber.set(String(s.number).trim(), s)
  }
  const counts = { missingCurrent: 0, tagChangedCurrent: 0,
                   tagChangedSnapshot: 0, padConflict: 0, clean: 0 }
  const rows: SidecarCompareRow[] = []
  for (const s of input.sidecar.students) {
    const cur = (s.number ? byNumber.get(String(s.number).trim()) : undefined) || byName.get(s.name)
    const audit = input.auditRows?.[s.name]
    const issues: SidecarCompareRow['issues'] = []
    const printedTag = String(s.tag || '')
    const currentTag = String(cur?.tag || '')
    if (!cur) issues.push('missing-current')
    else if (currentTag !== printedTag) issues.push('tag-changed-current')
    if (audit && String(audit.rosterTag || '') !== printedTag) issues.push('tag-changed-snapshot')
    if (s.padId && audit?.auditPadId && String(audit.auditPadId) !== String(s.padId)) {
      issues.push('pad-conflict')
    }
    if (issues.includes('missing-current')) counts.missingCurrent++
    if (issues.includes('tag-changed-current')) counts.tagChangedCurrent++
    if (issues.includes('tag-changed-snapshot')) counts.tagChangedSnapshot++
    if (issues.includes('pad-conflict')) counts.padConflict++
    if (!issues.length) counts.clean++
    if (issues.length) {
      rows.push({
        name: s.name, number: s.number, printedTag, currentTag,
        ...(audit?.auditTag ? { auditTag: String(audit.auditTag) } : {}),
        ...(s.padId ? { printedPadId: String(s.padId) } : {}),
        ...(audit?.auditPadId ? { auditPadId: String(audit.auditPadId) } : {}),
        issues,
      })
    }
  }
  return {
    packMismatch: !!input.sidecar.packId
      && !!input.currentPackId && input.sidecar.packId !== input.currentPackId,
    sidecarPackId: input.sidecar.packId,
    currentPackId: String(input.currentPackId || ''),
    checked: input.sidecar.students.length,
    counts,
    rows,
    unboundTags: input.sidecar.unboundTags || [],
  }
}
