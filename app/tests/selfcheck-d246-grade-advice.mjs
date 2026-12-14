/** D246：转写失败的模型配置建议必须进入 PWA 与 CLI，而不是只显示底层异常。 */
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const appRoot = join(__dirname, '..')
const root = join(appRoot, '..')
const view = fs.readFileSync(join(appRoot, 'src/components/AiGradingPanel.vue'), 'utf8')
const cli = fs.readFileSync(join(root, 'engine/src/assist/cli.py'), 'utf8')
const transcribe = fs.readFileSync(join(root, 'engine/src/assist/grading/transcribe.py'), 'utf8')
const pkg = JSON.parse(fs.readFileSync(join(appRoot, 'package.json'), 'utf8'))
const errors = []
const must = (c, m) => { if (!c) errors.push(m) }

must(/__GRADE_ADVICE__/.test(cli), 'CLI 未输出结构化处理建议标记')
must(/transcribe_failure_advice/.test(cli) && /transcribe_failure_advice/.test(transcribe),
  'CLI 未复用转写失败建议生成器')
must(/非推理型视觉模型/.test(transcribe) && /max_tokens/.test(transcribe),
  '建议未说明换非推理视觉模型/提高输出预算')
must(/__GRADE_ADVICE__/.test(view) && /【处理建议】/.test(view),
  'PWA 未解析并展示处理建议')
must(/white-space:pre-wrap/.test(view), 'PWA 未保留多行建议的换行')
must(!!pkg.scripts?.['selfcheck:d246'], 'package.json 缺少 selfcheck:d246')

if (errors.length) {
  for (const e of errors) console.error(`✗ ${e}`)
  process.exit(1)
}
console.log('✓ 转写失败建议已同时接入 CLI 与 PWA')
console.log('✓ PWA 可展示多行、可操作的模型配置建议')
