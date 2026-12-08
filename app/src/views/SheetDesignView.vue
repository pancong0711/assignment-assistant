<script setup lang="ts">
/**
 * SheetDesignView.vue — docs/05-D39 合并视图 + docs/05-D45 段序重排：
 *   ① 版式与头部（工具栏/版式/页眉页脚/头部/水印）→ ② 内容（选题/变体绑定）
 *   → ③ 预览与清单（AMD iframe 实时 + 开关）→ ④ 输出与交付。
 * 一次编辑会话 = 自然工序顺序（用户拍板 2026-09-29）：先选定版式/水印等，
 * 再选题目，然后预览作业纸，最后交付。
 * 子组件复用：两侧/四段共享同一 pinia taskpad store（状态天然同步）。
 * 开关（includeAnswers/showSamples）挂本视图（③/④段共享，默认均不勾，D43-6）。
 * hash 兼容：/layout /content /designer /sheet 全部 redirect 到本视图（App.vue HASH_ALIASES）。
 */
import { onMounted, ref } from 'vue'
import SheetLayoutView from './SheetLayoutView.vue'
import SheetContentView from './SheetContentView.vue'
import SheetPreviewSection from '../components/SheetPreviewSection.vue'
import SheetOutputSection from '../components/SheetOutputSection.vue'
import AnswerPreviewSection from '../components/AnswerPreviewSection.vue'
import { useKbStore } from '../stores/kb'
import { useTaskpadStore } from '../stores/taskpad'
import { useSettingsStore } from '../stores/settings'
import { usePackStore } from '../stores/packs'
import { expandPadItems, type SheetHtmlPadInput } from '../lib/sheetHtml'
import { makeRandomSeed } from '../lib/taskpad'
import type { KbKind } from '../lib/kb'

const kb = useKbStore()
const pad = useTaskpadStore()

/** D161：重新随机翻译题种子（换一道翻译题）；写回作业纸 JSON 并保持可复现。 */
function reseedTranslation() {
  // 直接赋值即可（taskpad.current 是响应式对象；保存时随 toJson 落盘）
  pad.current.random_seed = makeRandomSeed()
}
const settings = useSettingsStore()
const packStore = usePackStore()

/* D89-N1：作业包（最上层：一次分层作业的全部作业纸集合） */
const newPackId = ref('')
const packMsg = ref('')
async function createPack() {
  const id = newPackId.value.trim()
  if (!id) { packMsg.value = '请填作业包名称/id'; return }
  packStore.newPack(id)
  newPackId.value = ''
  const r = await packStore.mutate({ action: 'save', id, pack: { id, name: id, pads: [] } })
  packMsg.value = r.offline
    ? `⚠ 作业包「${id}」仅保存在本浏览器：引擎未连接，尚未写盘。启动 start.bat 后请重新点「保存作业包」。`
    : `已新建作业包「${id}」`
}
async function saveCurrentPack() {
  const cur = packStore.current
  if (!cur) { packMsg.value = '请先新建/选择作业包'; return }
  const r = await packStore.mutate({ action: 'save', id: cur.id, pack: cur })
  packMsg.value = r.offline
    ? `⚠ 作业包「${cur.id}」仅保存在本浏览器：${r.error || '引擎未连接'}`
    : (r.ok ? `已保存作业包「${cur.id}」（${(cur.pads ?? []).length} 张作业纸）`
        : `保存失败：${r.error ?? '未知错误'}`)
}
async function deletePack() {
  const cur = packStore.current
  if (!cur) { packMsg.value = '请先选择作业包'; return }
  const r = await packStore.mutate({ action: 'delete', id: cur.id })
  packMsg.value = r.offline
    ? `⚠ 作业包「${cur.id}」已从本浏览器删除，但引擎未连接，尚未删除磁盘副本；启动后请再点一次删除。`
    : `已删除作业包「${cur.id}」`
}
onMounted(() => { packStore.refresh() })

/** D43-6 内容开关（默认不勾；③/④段共享） */
const includeAnswers = ref(false)
const showSamples = ref(false)
/** D43-7：水印双开关（默认勾选 = 现状视觉） */
const includeWatermark = ref(true)
const includePageText = ref(true)

const pageStatus = ref('')

/** ④段用回调：当前作业纸 PadInput + 模板学生清单 + 题库 xlsx 导出 */
function currentInput(): SheetHtmlPadInput {
  return {
    pad: JSON.parse(JSON.stringify(pad.current)),
    // D100-T7：参考答案走生效版（版本库置顶/最新版 → 回落 xlsx 列）
    items: expandPadItems(pad.current, (kind) => kb.book(kind as KbKind), kb.effectiveSolution),
  }
}
function templateStudents(): NonNullable<SheetHtmlPadInput['students']> {
  return showSamples.value
    ? [
        { name: '学生A', number: '2026xxxx01', class: 'classA', tag: '' },
        { name: '学生B', number: '2026xxxx02', class: 'classB', tag: '' },
      ]
    : [{ name: '', number: '', class: '', tag: '' }]
}
function getKbBinaries(): Record<string, ArrayBuffer | undefined> {
  return kb.exportBinaries()
}

onMounted(() => { /* 通知中心占位（各段经 notify 上抛 pageStatus） */ })
</script>

<template>
  <section class="design-view">
    <!-- D161：翻译题随机种子（每份作业纸随机抽 1 道翻译题；种子记进作业纸 JSON） -->
    <div class="card" style="margin:8px 12px 0">
      <p style="display:flex; gap:10px; align-items:center; flex-wrap:wrap; margin:0">
        <b>翻译题抽题种子</b>
        <code>{{ pad.current.random_seed ?? '（未设置）' }}</code>
        <button class="btn small" @click="reseedTranslation"
                title="重新随机 → 换一道翻译题（种子写回作业纸，之后重出仍是这道）">
          🎲 换一题
        </button>
        <span class="hint" style="margin:0">
          新建作业纸时自动随机生成一次并记下来，因此同一份作业纸**每次重出都是同一道题**；
          想换题点这里。
        </span>
      </p>
    </div>

    <!-- D89-N1：作业包（最上层；从大到小：作业包 → 作业纸 → 版式/内容） -->
    <div class="card" id="pack" style="margin:8px 12px 0; border-left:4px solid var(--c-primary, #3b82f6)">
      <h2 style="margin:0 0 6px">作业包 <small style="font-weight:400;color:var(--c-muted)">一次分层作业的全部作业纸（每类型/tag 一张）</small></h2>
      <p style="display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin:0 0 4px">
        <span class="hint" style="margin:0">当前作业包：</span>
        <select v-model="packStore.currentId">
          <option value="">（未选择）</option>
          <option v-for="pk in packStore.packs" :key="pk.id" :value="pk.id">
            {{ pk.id }}（{{ (pk.pads ?? []).length }} 张）
          </option>
        </select>
        <input v-model="newPackId" placeholder="新建作业包 id/名称" style="width:180px" />
        <button class="btn small" @click="createPack">＋ 新建作业包</button>
        <button class="btn small primary" :disabled="!packStore.current" @click="saveCurrentPack">💾 保存作业包</button>
        <button class="btn small" :disabled="!packStore.current" @click="deletePack">删除作业包</button>
        <span class="hint" style="margin:0" v-if="!packStore.online">（引擎离线：作业包仅存本浏览器）</span>
      </p>
      <p class="hint" style="margin:0;color:#b45309"
         v-if="packStore.pendingSync || pad.pendingSync">
        ⚠ 本机有未同步改动：作业包 {{ packStore.pendingCount }} 个、作业纸 {{ pad.pendingCount }} 份。
        请启动/连接引擎后重新保存对应项目确认写盘；在此之前不要清浏览器缓存。
        （也可在「导入/导出」页导出离线项目包做完整备份。）
      </p>
      <p class="hint" style="margin:0" v-if="packMsg">{{ packMsg }}</p>
      <p class="hint" style="margin:0" v-if="packStore.current">
        包内作业纸清单见下方③段；「仅保存」保存的是**当前这一张**作业纸并自动纳入本包。
      </p>
    </div>

    <p class="design-anchors">
      <a href="#form">① 版式</a>
      · <a href="#items">② 内容/变体绑定</a>
      · <a href="#preview">③ 预览/清单</a>
      · <a href="#output">④ 输出与交付</a>
      · <b>工艺顺序 = 版式 → 选题 → 预览 → 交付（docs/05-D45）</b>
    </p>
    <p class="hint" style="margin:6px 12px" v-if="pageStatus">{{ pageStatus }}</p>

    <div class="design-block" id="form">
      <SheetLayoutView @notify="(m) => { pageStatus = String(m) }" />
    </div>

    <div class="design-block" id="items">
      <SheetContentView />
    </div>

    <div class="design-block" id="preview-block">
      <SheetPreviewSection
        :include-answers="includeAnswers"
        :show-samples="showSamples"
        :include-watermark="includeWatermark"
        :include-page-text="includePageText"
        @update:include-answers="includeAnswers = $event"
        @update:show-samples="showSamples = $event"
        @update:include-watermark="includeWatermark = $event"
        @update:include-page-text="includePageText = $event"
        @notify="(m) => { pageStatus = String(m) }"
      />
    </div>

    <!-- D113-R2：参考答案预览（独立功能区，位于作业纸预览区下方） -->
    <div class="design-block" id="answer-preview-block">
      <AnswerPreviewSection @notify="(m) => { pageStatus = String(m) }" />
    </div>

    <div class="design-block" id="output-block">
      <!-- D113-R1：作业纸输出固定**不含**参考答案（学生版口径）。
           需要答案请用上方「参考答案预览」区单独打印/导出。 -->
      <SheetOutputSection
        :current-input="currentInput"
        :template-students="templateStudents"
        :include-answers="false"
        :show-samples="showSamples"
        :include-watermark="includeWatermark"
        :include-page-text="includePageText"
        :get-kb-binaries="getKbBinaries"
        :engine-buttons-disabled="settings.needsSetup"
        @notify="(m) => { pageStatus = String(m) }"
      />
    </div>
  </section>
</template>

<style scoped>
.design-anchors {
  position: sticky;
  top: 0;
  z-index: 3;
  background: var(--c-bg, #fff);
  padding: 6px 12px;
  border-bottom: 1px solid var(--c-border);
  font-size: 14px;
}
.design-item { margin-bottom: 12px; }
.design-block { padding: 10px 0; }
.design-block + .design-block { border-top: 2px dashed #ddd; padding-top: 16px; margin-top: 6px; }
</style>
