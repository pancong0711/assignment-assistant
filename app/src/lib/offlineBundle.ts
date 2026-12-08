/** offlineBundle.ts — 无引擎时的浏览器项目包导出/恢复。
 *
 *  目的：PWA 的名单、作业包、作业纸、水印素材、设置等都在 localStorage；
 *  清缓存/换浏览器就丢。这里把「会丢就找不回」的浏览器数据与题库/作业纸
 *  xlsx 一起打进现有导入导出 zip，作为完整的离线条目。
 *
 *  安全口径：
 *  - 只导出白名单 key；
 *  - settings 中的 engineToken / engineApiKey 等密钥不导出；
 *  - .runtime/、settings.local.json 仍不进入 zip（由 workspaceZip 白名单保证）。
 */

export const PWA_DATA_PATH = 'pwa/browser-data.json'

export interface PwaBundleFile {
  app: 'assignment-assistant'
  kind: 'pwa-browser-data'
  version: 1
  exportedAt: string
  data: Record<string, unknown>
}

const ALLOWED_KEYS: Array<[name: string, key: string]> = [
  ['roster-classes.v2', 'assignment-assistant.roster-classes.v2'],
  ['roster.v1', 'assignment-assistant.roster.v1'],
  ['kb.v1', 'assignment-assistant.kb.v1'],
  ['taskpads.v1', 'assignment-assistant.taskpads.v1'],
  ['taskpads.pending.v1', 'assignment-assistant.taskpads.pending.v1'],
  ['packs.v1', 'assignment-assistant.packs.v1'],
  ['packs.pending.v1', 'assignment-assistant.packs.pending.v1'],
  ['watermark.assets.v1', 'assignment-assistant.watermark.assets.v1'],
  ['watermark.styles.v1', 'assignment-assistant.watermark.styles.v1'],
  ['fig.assets.v1', 'assignment-assistant.fig.assets.v1'],
  ['settings.v1', 'assignment-assistant.settings.v1'],
]

/** 设置里只保留可恢复的偏好；token/apiKey 属敏感信息，永不进入离线包。 */
function scrubSettings(raw: string): unknown {
  const obj = JSON.parse(raw) as Record<string, unknown>
  delete obj.engineToken
  delete obj.engineApiKey
  return obj
}

export function collectPwaBrowserData(now = new Date()): PwaBundleFile {
  const data: Record<string, unknown> = {}
  for (const [name, key] of ALLOWED_KEYS) {
    try {
      const raw = localStorage.getItem(key)
      if (!raw) continue
      data[name] = name === 'settings.v1' ? scrubSettings(raw) : JSON.parse(raw)
    } catch { /* 单项损坏不影响其它数据 */ }
  }
  return {
    app: 'assignment-assistant',
    kind: 'pwa-browser-data',
    version: 1,
    exportedAt: now.toISOString(),
    data,
  }
}

/** 把离线包恢复进 localStorage；返回恢复/跳过条目，调用方负责提示并刷新页面。 */
export function restorePwaBrowserData(raw: unknown): { restored: string[]; skipped: string[] } {
  const restored: string[] = []
  const skipped: string[] = []
  const obj = raw as Partial<PwaBundleFile>
  if (!obj || obj.app !== 'assignment-assistant' || obj.kind !== 'pwa-browser-data'
      || obj.version !== 1 || !obj.data || typeof obj.data !== 'object') {
    return { restored, skipped: ['文件不是有效的 PWA 浏览器数据包'] }
  }
  const byName = new Map(ALLOWED_KEYS.map(([name, key]) => [name, key]))
  for (const [name, value] of Object.entries(obj.data)) {
    const key = byName.get(name)
    if (!key) { skipped.push(name); continue }
    try {
      localStorage.setItem(key, JSON.stringify(value))
      restored.push(name)
    } catch { skipped.push(name) }
  }
  return { restored, skipped }
}
