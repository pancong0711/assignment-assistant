<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { KB_KINDS, KB_KIND_LABELS, STUDENT_TAGS, STUDENT_TAG_LABELS, type KbKind } from '../lib/kb'
import { useKbStore } from '../stores/kb'
import { useTaskpadStore } from '../stores/taskpad'
import { useRosterStore } from '../stores/roster'
import { usePackStore } from '../stores/packs'
import { parseTaskpad, missingBoundTags, padInferredTag, resolveBindTag, type PadBinding } from '../lib/taskpad'
import { batchCommand, batchPaths, buildVariantBatchZip, ensureDefaultSheetHtmlProvider, setBatchHtmlIncludeSolution } from '../lib/variantBatch'
import { downloadBlob } from '../lib/fsAccess'

/** 作业纸内容（M-A S1 拆分，docs/05-D25；docs/05-D43 D43-4/6 重排）：一份模板的"题目构成"。
 *  kind×章题选篮（含跨 kind/tag 提示文）→ items 列表编辑 → target_tag 标注；
 *  作业纸清单列表与 D23 变体编排绑定面板（原 RosterView「变体编排」卡整体迁入，
 *  绑定 store（taskpad.setSavedTargetTag）不动；RosterView 仅留指向本页的提示链接，
 *  避免同一功能双入口）。整班 batch zip 生成也随编排面板迁到本页（打完 tag 后一步到位）。 */

const kb = useKbStore()
const pad = useTaskpadStore()
const roster = useRosterStore()
const packs = usePackStore()

/** D135：整班 batch zip 的作业纸范围 —— **优先当前作业包**。
 *
 *  此前直接用 `pad.savedJsons()`（全库作业纸），会把别的作业包的作业纸
 *  也打进本次交付包（mapping 里凭空多出 tag）。现与「整班预览」同口径：
 *  有当前包 → 只取包内作业纸；没有包 → 回落到全库并**明确告知**。
 */
const batchPads = computed(() => {
  const inPack = packs.packPadJsons(pad.savedJsons())
  if (inPack.pads.length) {
    return { pads: inPack.pads.map((x: { id: string; json: string }) => ({ id: x.id, json: x.json })),
             scope: `当前作业包 ${inPack.packId}`,
             dangling: inPack.dangling }
  }
  return { pads: pad.savedJsons(), scope: '全部已保存作业纸（未选作业包）',
           dangling: [] as string[] }
})

const status = ref('')

/* ---------- 选题（kind / 章 / 题） ---------- */
const selKind = ref<KbKind>('problems')
const selChap = ref('')
const rowFilter = ref('')
const dragItem = ref<number | null>(null)
function onDropItem(target: number) { const src = dragItem.value; dragItem.value = null; if (src === null || src === target) return; const arr = pad.current.items; const [moved] = arr.splice(src, 1); arr.splice(target, 0, moved) }
/** D82：逐题编号覆盖（labels[id]）；空值=回落 layout.numbering 的默认口径。 */
function itemLabels(itemIdx: number): Record<string, string> {
  const it = pad.current.items[itemIdx]
  if (!it) return {}
  if (!it.labels) it.labels = {}
  return it.labels
}
function setLabel(itemIdx: number, id: string, value: string) {
  const labels = itemLabels(itemIdx)
  const v = value.trim()
  if (v) labels[id] = v
  else delete labels[id]
}
/** D109：从作业纸中移除单个题号（保留其它题；分组空了再清掉该分组）。
 *  场景：某题预览异常时，先移除再重新"加入作业纸"以触发重排。 */
function removeQuestion(itemIdx: number, id: string) {
  const it = pad.current.items[itemIdx]
  if (!it) return
  const i = it.ids.indexOf(id)
  if (i < 0) return
  if (it.ids.length === 1) {
    if (!window.confirm(`移除「${id}」后该组已无题目，将同时删除这一组。继续？`)) return
  }
  pad.removeId(itemIdx, i)
  if (it.labels) delete it.labels[id]      // 编号覆盖也一并清掉，避免重新加入时串号
  if (it.ids.length === 0) pad.removeItem(itemIdx)
}

const selectedIds = ref<string[]>([])
const itemTag = ref('')

watch([selKind, selChap], () => { selectedIds.value = [] })

const chapRows = computed(() => {
  const c = kb.book(selKind.value).chapters.find((x) => x.name === selChap.value)
  if (!c) return []
  const f = rowFilter.value.trim().toLowerCase()
  const rows = f ? c.rows.filter((r) => r.content.toLowerCase().includes(f) || r.id.toLowerCase().includes(f)) : c.rows
  return rows
})

function toggleId(id: string) {
  const i = selectedIds.value.indexOf(id)
  if (i >= 0) selectedIds.value.splice(i, 1)
  else selectedIds.value.push(id)
}

/** 当前选篮的 tag 组成（跨 kind/tag 提示用） */
const selCrossKinds = computed(() => {
  const kinds = new Set<string>()
  for (const it of pad.current.items) kinds.add(it.kb)
  return [...kinds]
})
const selCrossTags = computed(() => {
  const tags = new Set<string>()
  for (const it of pad.current.items) if (it.tag) tags.add(it.tag)
  return [...tags]
})
const curInferredTag = computed(() => padInferredTag(pad.current.items, pad.current.target_tag))
const mixedTagWarn = computed(() => !pad.current.target_tag && pad.current.items.length > 0 && !curInferredTag.value)

function addSelection() {
  if (!selectedIds.value.length) return
  pad.addItem({ kb: selKind.value, chap: selChap.value, ids: [...selectedIds.value], tag: itemTag.value })
  status.value = `已加入 ${selectedIds.value.length} 题（${selKind.value}/${selChap.value}${itemTag.value ? ` · tag=${itemTag.value}` : ''}）`
  selectedIds.value = []
}

/* ---------- 当前作业纸 target_tag 标注 ---------- */
const targetTagOn = computed({
  get: () => pad.current.target_tag ?? '',
  set: (v: string) => { pad.current.target_tag = v || undefined },
})

/* ---------- D23 变体编排（docs/05-D23 / 12-B3.5）：tag→作业纸绑定 + 一键 batch zip ---------- */
/** 绑定下拉选项：STUDENT_TAGS + 名单里出现但不在表内的 tag（容错） */
const tagOptions = computed<string[]>(() => {
  const set = new Set<string>(STUDENT_TAGS)
  for (const t of Object.keys(roster.tagCounts)) set.add(t)
  return [...set]
})

/** 各已保存作业纸的绑定明细（target_tag + 有效性推断） */
const padRows = computed(() => pads_savedRows())
function pads_savedRows() {
  return pad.saved.flatMap((s) => {
    try {
      const p = parseTaskpad(JSON.parse(s.json))
      return [{
        id: s.id,
        title: String(p.layout.header.title ?? '') || '—',
        targetTag: p.target_tag ?? '',
        tagItems: p.items,
        items: p.items.length,
        questions: p.items.reduce((n, i) => n + i.ids.length, 0),
        layout: `${p.layout.orientation === 'landscape' ? '横版' : '竖版'}·${p.layout.per_page}题页`,
        inferred: padInferredTag(p.items, p.target_tag),
      }]
    } catch {
      return []
    }
  })
}
const bindings = computed<PadBinding[]>(() =>
  padRows.value.map((r) => ({ id: r.id, binding: r.targetTag, items: r.tagItems })))

/** 名单里有 tag 但没有绑定包 → 黄色提示（可加 --default 兜底 / 回本页补变体） */
const missingTags = computed(() => missingBoundTags(roster.tagCounts, bindings.value))
/** 多个包推向同一 tag 的冲突（引擎会拒绝后进映射） */
const dupTags = computed(() => {
  const seen = new Map<string, number>()
  for (const b of bindings.value) {
    const t = resolveBindTag(b)
    if (t) seen.set(t, (seen.get(t) ?? 0) + 1)
  }
  return [...seen.entries()].filter(([, n]) => n > 1).map(([t]) => t)
})

/** D124：目录名用**班级名**（RosterClass.name），不用 students[0].class。
 *  后者是导入的原始班级字段（如 `2025-化工25班`），会造成两套目录。 */
const classDirName = computed(() => {
  const cur = roster.classes[roster.activeClassId]
  return String(cur?.name || '').trim()
})
const bp = computed(() => batchPaths(classDirName.value))
const batchCmdPreview = computed(() =>
  batchCommand(bp.value.roster, padRows.value.map((r) => bp.value.task(r.id)), bp.value.classDir, missingTags.value))

function setBinding(id: string, ev: Event) {
  const ok = pad.setSavedTargetTag(id, (ev.target as HTMLSelectElement).value)
  status.value = ok ? `已把作业纸 ${id} 绑定到目标 tag（target_tag 同步进作业纸 JSON）。` : `作业纸 ${id} 绑定失败（JSON 损坏）。`
}

/** D57-2：zip 内嵌 sheets/*.html 是否含参考答案（默认不勾=学生版/出题版）。 */
const batchIncludeAnswers = ref(false)

const exportingBatch = ref(false)
async function downloadBatchZip() {
  if (!roster.students.length) {
    status.value = '名单为空：先到「班级与标签」导入/生成带 tag 名单，再一键生成 batch 包。'
    return
  }
  if (!padRows.value.length) {
    status.value = '作业纸清单为空：先在本页保存作业纸（每份可绑 target_tag）。'
    return
  }
  exportingBatch.value = true
  try {
    // D100-T7：batch zip 内嵌 HTML 的参考答案同样走生效版
    await ensureDefaultSheetHtmlProvider((kind) => kb.book(kind as never), kb.effectiveSolution)
    setBatchHtmlIncludeSolution(batchIncludeAnswers.value)   // D57-2
    const { blob, cd, padCount } = await buildVariantBatchZip(
      roster.students, batchPads.value.pads, classDirName.value)
    downloadBlob(blob, `batch-package-${new Date().toISOString().slice(0, 10)}.zip`)
    roster.registerArtifact({ name: `batch-package-${new Date().toISOString().slice(0, 10)}.zip`, kind: 'batch-zip', via: 'browser-download', bytes: blob.size })
    const scopeNote = batchPads.value.scope
    const danglingNote = batchPads.value.dangling.length
      ? `；注意：包内引用了 ${batchPads.value.dangling.length} 份找不到的作业纸（${batchPads.value.dangling.join('、')}）` : ''
    status.value = `已生成整班 batch 交付包（班级 ${cd}，范围：${scopeNote}）：${padCount} 份作业纸 + roster.xlsx + batch.json + README（内嵌 HTML 口径：${batchIncludeAnswers.value ? '教师版含答案' : '学生版不含答案'}）。解压到引擎 workspace 根目录后按 README 执行 assist sheet batch 即可（batch PDF 通道本身不含答案）${danglingNote}。`
  } catch (e) {
    status.value = `batch 包生成失败：${(e as Error).message}`
  } finally {
    exportingBatch.value = false
  }
}
</script>

<template>
  <section>
    <div class="card">
      <h2>作业纸内容 <small style="font-weight:400;color:var(--c-muted)">一份模板的"题目构成"：kind×章选题 → items → target_tag 标注（docs/05-D25）</small></h2>
      <p class="hint">
        版式（「作业纸版式」页）+ 题目构成（本页）共同生成一个作业纸（schema 不变，仅 UI 分屏）。
        数据来自「题库编辑器」载入的 xlsx（或示例数据）。作业纸 JSON 交给 engine：
        assist sheet make --task &lt;file&gt; 即可出打印级 PDF（D1 CLI 超集）。
      </p>
      <div class="notice" v-if="!kb.hasData">题库为空：请先到「题库编辑器」载入 xlsx 或示例数据，再回来选题。</div>
      <p class="hint" v-if="status">{{ status }}</p>
    </div>

    <!-- D117-R4：整行单列堆叠（原多列并排导致高度不齐、留白多） -->
    <div style="display:flex; flex-direction:column; gap:16px; align-items:stretch">
      <div class="card" style="width:100%; min-width:0">
        <h2>① 选题（kind / 章 / 题）</h2>
        <p>
          <label class="field">kind：
            <select v-model="selKind">
              <option v-for="k in KB_KINDS" :key="k" :value="k">{{ KB_KIND_LABELS[k] }}</option>
            </select>
          </label>
          <label class="field">章：
            <select v-model="selChap">
              <option v-for="c in kb.book(selKind).chapters" :key="c.name" :value="c.name">{{ c.name }}</option>
            </select>
          </label>
        </p>
        <p>
          <label class="field">搜索：<input type="text" v-model="rowFilter" style="width:130px" /></label>
          <label class="field">分层标签 tag：<select v-model="itemTag" style="width:170px"><option value="">（无）</option><option v-for="tg in STUDENT_TAGS" :key="tg" :value="tg">{{ STUDENT_TAG_LABELS[tg] }}</option></select></label>
        </p>
        <p class="hint" v-if="selCrossKinds.length">
          当前包已含 kind：<code>{{ selCrossKinds.join('、') }}</code><template v-if="selCrossTags.length">；分层 tag：<code>{{ selCrossTags.map((t) => STUDENT_TAG_LABELS[t] ?? t).join('、') }}</code></template>。
          同一份作业纸可跨 kind 混编；分层 tag 用于变体编排（每个 tag 需一份对应作业纸）。
        </p>
        <div v-if="chapRows.length" style="max-height:260px; overflow:auto; border:1px solid var(--c-border); border-radius:8px; padding:6px">
          <label v-for="r in chapRows" :key="r.id" style="display:block; font-size:13px; padding:2px 0">
            <input type="checkbox" :checked="selectedIds.includes(r.id)" @change="toggleId(r.id)" />
            <b>{{ r.id }}</b>：{{ r.content.slice(0, 60) }}{{ r.content.length > 60 ? '…' : '' }}
          </label>
        </div>
        <p class="hint" v-else>该 kind/章暂无题目（或题库为空）。</p>
        <p>
          <button class="btn primary" :disabled="!selectedIds.length" @click="addSelection">加入作业纸（{{ selectedIds.length }}）</button>
        </p>

        <h3>② 已选组（items）</h3>
        <ol style="font-size:13px; padding-left:18px; margin:4px 0">
          <li v-for="(it, idx) in pad.current.items" :key="idx" style="margin-bottom:6px"
              draggable="true"
              @dragstart="dragItem = idx" @dragover.prevent
              @drop="onDropItem(idx)">
            {{ it.kb }} / {{ it.chap }} / tag={{ it.tag || '—' }} · {{ it.ids.length }} 题
            <button class="btn small" style="margin-left:6px" :disabled="idx === 0" @click="pad.moveItem(idx, -1)">↑</button>
            <button class="btn small" style="margin-left:2px" :disabled="idx === pad.current.items.length - 1" @click="pad.moveItem(idx, 1)">↓</button>
            <button class="btn small" style="margin-left:6px" @click="pad.removeItem(idx)">移除</button>
            <details style="margin-left:18px">
              <summary class="hint" style="cursor:pointer">
                题目明细：排序 / 编号 / 单题移除（{{ it.ids.join('、') }}）
              </summary>
              <div style="margin:4px 0">
                <span v-for="(id, i) in it.ids" :key="id" style="display:inline-block; margin:2px 6px 2px 0; white-space:nowrap">
                  {{ id }}
                  <button class="btn small" :disabled="i === 0" title="上移" @click="pad.moveId(idx, i, -1)">↑</button>
                  <button class="btn small" :disabled="i === it.ids.length - 1" title="下移" @click="pad.moveId(idx, i, 1)">↓</button>
                  <button class="btn small" title="从作业纸移除这道题（不删题库原题）"
                          @click="removeQuestion(idx, id)">✕</button>
                  <input type="text" placeholder="编号(可空)" style="width:64px; margin-left:4px"
                         :value="itemLabels(idx)[id] ?? ''"
                         @change="setLabel(idx, id, ($event.target as HTMLInputElement).value)" />
                </span>
              </div>
            </details>
          </li>
        </ol>
        <p class="hint" v-if="!pad.current.items.length">尚未选择题目。</p>

        <h3>③ 目标 tag 标注（target_tag，docs/05-D23）</h3>
        <p>
          <label class="field" title="D23 变体编排：该作业纸面向的学生分层 tag；留空则引擎按 items 的唯一 tag 自动绑定（mixed-tag 包需显式指定）。">
            目标 tag (target_tag)：
            <select v-model="targetTagOn" style="max-width:190px">
              <option value="">（自动：由 items 唯一 tag 推断）</option>
              <option v-for="t in STUDENT_TAGS" :key="t" :value="t">{{ STUDENT_TAG_LABELS[t] }}</option>
            </select>
          </label>
        </p>
        <p class="hint" v-if="curInferredTag">
          引擎 batch 绑定口径（pad_tag）：本包将面向 tag=<code>{{ curInferredTag }}</code>{{ pad.current.target_tag ? '（target_tag 显式绑定）' : '（items 唯一 tag 自动推断）' }}。
        </p>
        <p class="hint" v-else-if="mixedTagWarn">⚠ 本包 items 混合多个 tag 且未显式绑定 target_tag：引擎 <code>sheet batch</code> 将拒收（需上方绑定目标 tag，或 CLI --map）。</p>
        <p class="hint" v-else>尚未选题：选完题（或绑定显式 target_tag）后这里显示引擎绑定的 tag。</p>
      </div>

      <details class="card" id="variant-orchestration" style="width:100%; min-width:0">
        <summary style="cursor:pointer; font-weight:600; font-size:15px">
          高级：变体编排与 batch 交付（D23）
          <span class="hint" style="font-weight:400; margin-left:8px">
            {{ padRows.length }} 张作业纸<template v-if="missingTags.length"> · ⚠ 缺 {{ missingTags.length }} 个 tag</template><template v-if="dupTags.length"> · ⚠ {{ dupTags.length }} 个 tag 冲突</template>
          </span>
        </summary>
        <div style="margin-top:10px">
        <p class="hint">
          这里的表和 <code>target_tag</code> 同步，用来检查整班分层映射是否完整；整班预览/打印仍在「班级与标签」页。
          「一键生成 batch 交付包」用于离线执行 <code>assist sheet batch</code> 出 PDF。
        </p>
        <p class="hint" v-if="Object.keys(roster.tagCounts).length">
          名单 tag 分布（roster.tagCounts，来自「班级与标签」）：<template v-for="(c, t, i) in roster.tagCounts" :key="t"><code>{{ STUDENT_TAG_LABELS[t] ?? t }}</code>×{{ c }}<template v-if="i < Object.keys(roster.tagCounts).length - 1">；</template></template>
        </p>
        <div class="notice" v-if="missingTags.length" style="border-color:#c9a227;color:#7a5c00">
          ⚠ 缺包 tag：<code>{{ missingTags.join('、') }}</code> —— 名单里这些 tag 有学生，但没有任何作业纸绑定到它，
          引擎 <code>sheet batch</code> 会跳过这部分人。
          处理：在本页为这些 tag 补建变体作业纸（选题时给对应 tag），或临时用 CLI <code>--default &lt;兜底作业纸&gt;</code> 为未覆盖学生兜底。
        </div>
        <p class="hint" v-if="dupTags.length">⚠ 同一 tag 被多个作业纸绑定（{{ dupTags.join('、') }}）：引擎仅认先到的一份，请去重。</p>
        <table class="grid" v-if="padRows.length" style="font-size:12px">
          <thead>
            <tr><th>id</th><th>标题</th><th>题组/题数</th><th>版式</th><th>目标 tag 推断</th><th style="width:190px">绑定到 tag（target_tag）</th></tr>
          </thead>
          <tbody>
            <tr v-for="r in padRows" :key="r.id">
              <td style="max-width:150px; word-break:break-all">{{ r.id }}</td>
              <td>{{ r.title }}</td>
              <td style="text-align:center">{{ r.items }} 组 / {{ r.questions }} 题</td>
              <td style="white-space:nowrap">{{ r.layout }}</td>
              <td style="white-space:nowrap">
                {{ r.inferred ? (STUDENT_TAG_LABELS[r.inferred] ?? r.inferred) + (r.targetTag ? '（显式）' : '（自动）') : '⚠ 混合 tag，需显式绑定' }}
              </td>
              <td>
                <select :value="r.targetTag" @change="setBinding(r.id, $event)" style="max-width:160px">
                  <option value="">（未绑定：按 items 推断）</option>
                  <option v-for="t in tagOptions" :key="t" :value="t">{{ STUDENT_TAG_LABELS[t] ?? t }}</option>
                </select>
              </td>
            </tr>
          </tbody>
        </table>
        <p class="hint" v-else>作业纸清单为空：先在本页保存作业纸后回到这里绑定。</p>
        <p>
          <label class="field" title="D57-2：不勾=zip 内嵌 sheets/*.html 为学生版（不含参考答案）；勾选=教师版。引擎 batch PDF 通道本身不含答案，此开关只影响 zip 内 HTML。">
            <input type="checkbox" v-model="batchIncludeAnswers" /> 内嵌 HTML 含参考答案
          </label>
          <button class="btn primary" :disabled="exportingBatch || !roster.students.length || !padRows.length" @click="downloadBatchZip">📦 一键生成整班 batch 交付包（zip：roster.xlsx + tasks/*.taskpad.json + batch.json + README）</button>
        </p>
        <p class="hint">README 内含整条命令示例（教师本机执行即出整班分层作业纸）：</p>
        <pre class="hint" style="white-space:pre-wrap; font-size:11px; background:var(--c-bg,#f7f7f9); padding:8px; border-radius:6px"><code>{{ batchCmdPreview }}</code></pre>
        <details class="hint" style="margin-top:6px">
          <summary style="cursor:pointer">zip 目录结构与离线说明</summary>
          <p>
            对齐 docs/04 §1：<code>classes/&lt;班级&gt;/roster/roster.xlsx</code>、<code>tasks/&lt;id&gt;.taskpad.json</code>、
            <code>batch.json</code> 仅元数据。不依赖引擎在线/LLM/学习通；FSA 降级照 D11（浏览器下载，教师手动解压）。
          </p>
        </details>
        </div>
      </details>
    </div>

  </section>
</template>
