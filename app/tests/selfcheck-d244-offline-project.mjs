/** D244：PWA 离线项目包 —— 浏览器数据白名单收集/恢复，且永不导出密钥。 */
import assert from 'node:assert/strict'
import { collectPwaBrowserData, restorePwaBrowserData } from '../src/lib/offlineBundle.ts'

const mem = new Map()
globalThis.localStorage = {
  getItem: (k) => mem.has(k) ? mem.get(k) : null,
  setItem: (k, v) => { mem.set(k, String(v)) },
  removeItem: (k) => { mem.delete(k) },
  clear: () => mem.clear(),
}

localStorage.setItem('assignment-assistant.roster-classes.v2', JSON.stringify({ classes: { c1: { id: 'c1' } } }))
localStorage.setItem('assignment-assistant.packs.v1', JSON.stringify([{ id: 'hw1', pads: [] }]))
localStorage.setItem('assignment-assistant.packs.pending.v1', JSON.stringify({ saves: ['hw1'], deletes: [] }))
localStorage.setItem('assignment-assistant.taskpads.v1', JSON.stringify([{ id: 'p1', json: '{}' }]))
localStorage.setItem('assignment-assistant.taskpads.pending.v1', JSON.stringify(['p1']))
localStorage.setItem('assignment-assistant.settings.v1', JSON.stringify({
  engineUrl: 'http://127.0.0.1:8601', engineToken: 'secret-token', engineApiKey: 'secret-key',
  workspaceLabel: '测试',
}))

const pkg = collectPwaBrowserData(new Date('2026-12-08T00:00:00Z'))
assert.equal(pkg.kind, 'pwa-browser-data')
assert.ok(pkg.data['packs.v1'])
assert.deepEqual(pkg.data['packs.pending.v1'], { saves: ['hw1'], deletes: [] })
assert.deepEqual(pkg.data['taskpads.pending.v1'], ['p1'])
assert.equal(pkg.data['settings.v1'].engineToken, undefined, 'engineToken 不得进入离线包')
assert.equal(pkg.data['settings.v1'].engineApiKey, undefined, 'engineApiKey 不得进入离线包')
assert.equal(pkg.data['settings.v1'].workspaceLabel, '测试')

mem.clear()
const rr = restorePwaBrowserData(JSON.parse(JSON.stringify(pkg)))
assert.ok(rr.restored.includes('roster-classes.v2'))
assert.deepEqual(JSON.parse(localStorage.getItem('assignment-assistant.packs.v1')), [{ id: 'hw1', pads: [] }])
assert.deepEqual(JSON.parse(localStorage.getItem('assignment-assistant.packs.pending.v1')),
  { saves: ['hw1'], deletes: [] })

const bad = restorePwaBrowserData({ app: 'x', kind: 'pwa-browser-data', version: 1, data: {} })
assert.equal(bad.restored.length, 0)
assert.match(bad.skipped[0], /不是有效/)

console.log('OK d244-offline-project：浏览器数据可备份/恢复，密钥剔除，坏包拒绝')
