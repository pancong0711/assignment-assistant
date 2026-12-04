/** D240：全班批阅任务必须可见、可接续；逐生按钮不得把全班任务当成该生任务。 */
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const appRoot = join(__dirname, '..')
const root = join(appRoot, '..')
const view = fs.readFileSync(join(appRoot, 'src/components/AiGradingPanel.vue'), 'utf8')
const client = fs.readFileSync(join(appRoot, 'src/lib/engineClient.ts'), 'utf8')
const serve = fs.readFileSync(join(root, 'engine/src/assist/serve.py'), 'utf8')
const flow = fs.readFileSync(join(root, 'engine/src/assist/grading/flow.py'), 'utf8')
const cli = fs.readFileSync(join(root, 'engine/src/assist/cli.py'), 'utf8')
const pkg = JSON.parse(fs.readFileSync(join(appRoot, 'package.json'), 'utf8'))
const errors = []
const must = (c, m) => { if (!c) errors.push(m) }

// 1) 全班任务也走统一 pollJob（持久化 + 取消 + 统计 + 完成后刷新）
must(/const res = await pollJob\(start\.jobId, jobName, '', pollScope\)/.test(view),
  '全班批阅未走统一 pollJob')
must(/await refreshAfterGrade\(\)/.test(view), '批阅结束后未统一刷新 AI 状态/报告进度')
must(/refreshReportProgress\(\)/.test(view), '刷新后未读取报告进度')
must(/withDraft === 0/.test(view), '任务结束但草稿为空时没有可见告警')

// 2) 409-busy 不再冒充当前学生任务
must(/本生批阅未启动/.test(view), 'busy 时仍把全局任务当成该生任务')
must(/runningScope/.test(client) && /runningScope/.test(serve),
  'busy 响应未携带任务真实范围')
must(/requested_students/.test(serve) && /"scope": "student" if requested_students else "class"/.test(serve),
  '引擎未记录运行任务是全班还是逐生')
must(/busy\.value \|\| gradeJob\.value/.test(view), '任务运行时行内按钮未加锁')
must(/\|\| busy \|\| !!gradeJob/.test(view), '逐生按钮 template 未在任务运行时禁用')

// 3) 草稿落盘失败必须可见
must(/draft_persist/.test(flow), 'flow 未把草稿落盘结果带回')
must(/__DRAFT_PERSIST__/.test(cli), 'CLI 未输出草稿落盘结果标记')
must(/__DRAFT_PERSIST__/.test(view) && /本地批阅草稿写入失败/.test(view),
  '前端未提示草稿写入失败')

must(/selfcheck:d240/.test(String(pkg.scripts?.['selfcheck'] || '')), 'selfcheck 链未接入 d240')
must(!!pkg.scripts?.['selfcheck:d240'], 'package.json 缺少 selfcheck:d240')

if (errors.length) {
  for (const e of errors) console.error(`✗ ${e}`)
  process.exit(1)
}
console.log('✓ 全班任务统一持久化跟踪，完成后刷新 AI 状态/报告进度')
console.log('✓ 409-busy 明确区分全班/逐生，逐生按钮不再把全班任务当成本生任务')
console.log('✓ 草稿落盘失败会显示真实原因（不再“批阅完成但逐生审核全空”）')
console.log('✓ D240 selfcheck 已接入 npm run selfcheck')
