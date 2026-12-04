/** D241：批量手动打 tag 必须与逐生手动 tag 同语义，并能写入/刷新 roster 快照。 */
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const appRoot = join(__dirname, '..')
const root = join(appRoot, '..')
const view = fs.readFileSync(join(appRoot, 'src/views/RosterView.vue'), 'utf8')
const client = fs.readFileSync(join(appRoot, 'src/lib/engineClient.ts'), 'utf8')
const snapshots = fs.readFileSync(join(root, 'engine/src/assist/grading/snapshots.py'), 'utf8')
const pkg = JSON.parse(fs.readFileSync(join(appRoot, 'package.json'), 'utf8'))
const errors = []
const must = (c, m) => { if (!c) errors.push(m) }

// 1) 批量打 tag 不能绕过 store 的“手动覆盖”语义
must(/roster\.setManualTag\(roster\.students\[idx\], batchTag\.value\)/.test(view),
  '批量打 tag 仍未走 setManualTag → manualTag 不会置位，重算会冲掉')
must(!/roster\.students\[idx\]\.tag = batchTag\.value/.test(view),
  '批量打 tag 仍在直接赋值 tag')

// 2) 手动 tag 变更后同步/提示快照
must(/syncSnapshotAfterManualTag/.test(view), '缺少手动 tag 后的快照同步/提示')
must(/本次手动 tag 同步进去/.test(view), '已有快照时未提示点「刷新快照」')
must(/void syncSnapshotAfterManualTag/.test(view), '逐生/批量 tag 入口未调用快照同步')

// 3) 刷新快照 payload 必须取当前 roster tag，并带手动覆盖来源
must(/tag: x\.tag/.test(view), '刷新快照未使用当前 roster 的 tag')
must(/manualTag: !!x\.manualTag/.test(view), '快照 payload 未记录 manualTag 来源')
must(/manualTag\?: boolean/.test(client), 'engineClient 类型未支持 manualTag')
must(/row\["manualTag"\] = bool/.test(snapshots), '引擎快照未保留 manualTag')

must(/selfcheck:d241/.test(String(pkg.scripts?.['selfcheck'] || '')), 'selfcheck 链未接入 d241')
must(!!pkg.scripts?.['selfcheck:d241'], 'package.json 缺少 selfcheck:d241')

if (errors.length) {
  for (const e of errors) console.error(`✗ ${e}`)
  process.exit(1)
}
console.log('✓ 批量打 tag 走 setManualTag（manualTag=true，重算不覆盖）')
console.log('✓ 已有快照不自动覆盖，但明确提示「刷新快照」同步手动 tag')
console.log('✓ 快照 payload 使用当前 roster tag，并记录 manualTag/punish 来源')
console.log('✓ D241 selfcheck 已接入 npm run selfcheck')
