# D238 需求单：课堂资料知识点整合（多文件合并 → AI 语义去重 → 课程集合）

> 日期：2026-11-27
> 状态：**已完成**
> 关联：D131（课堂资料知识点清单）、D138（章→主题两层分类）、D168（别名归一/共现统计）、
> D130（受控词表 `knowledge-terms.json`）、D126-B/D135（教师报告与趋势）

## 0. 一句话

教师对多份课堂资料分别执行「AI 建议知识点」时，建议**先按文件批次合并、不互相替换**；
再点「AI 整合」按**概念含义**做语义去重（同义名、别名、跨章重复归并），
教师确认后形成**整个课程的知识点集合**，并为后续题目关联、作答步骤关联与得失分分析提供
稳定概念 id 与统一规范名。

## 1. 教师问题 / 设计问题

原始流程中每次 `materials suggest` 都写同一个
`materials/<chap>/知识点清单.ai.json`：

- 选 A 文件识别 → 得到 A 的知识点；
- 再选 B 文件识别 → **B 的结果覆盖 A**；
- 如果某次选 A+B，又会与之前单文件结果产生重复；
- 同一概念可能出现「动量守恒 / 动量守恒定律 / 动量守恒律」多个条目；
- 不同章节之间也缺少统一课程级知识点集合，后续题目和作答步骤无法稳定关联到同一概念。

因此要明确操作语义：

| 问题 | 结论 |
|---|---|
| 不同文件的建议是合并还是替换？ | **先合并**：按所选文件集合落成 suggestion batch，不同批次累加；同文件集合重跑只替换自己的批次。 |
| 合并后还要不要 AI 再整理？ | **要**：先做无模型的术语级合并（不丢批次），再显式点「AI 整合」按概念语义合并/去重。 |
| 课程知识点集合从哪来？ | 跨章节汇总建议 → AI 课程级整合 → 教师确认 → 冻结 `课程知识点.md/.json` 并同步受控词表。 |
| 后续题目/步骤关联靠什么？ | 统一规范名 + aliases + 稳定 `id` + chapters/source_files/evidence 溯源信息。 |

## 2. 操作语义（定稿）

### 2.1 第一层：建议批次累加（不调用额外模型）

`知识点清单.ai.json` 升级为 v2：

```jsonc
{
  "version": 2,
  "chap": "chap04",
  "batches": [
    {
      "batchId": "batch-abc123",
      "files": ["_source/lecture01.pptx"],
      "generatedAt": "2026-11-27 10:00:00",
      "provider": "…", "model": "…",
      "knowledge": [
        {"term": "动量守恒", "aliases": ["动量守恒定律"],
         "topic": "动量定理", "importance": "core",
         "source_files": ["_source/lecture01.pptx"], "evidence": "第5页…"}
      ],
      "logic": [], "notes": "", "source": {…}
    }
  ],
  "knowledge": [/* 所有批次的确定性术语级并集 */],
  "logic": [],
  "batch_count": 1,
  "raw_term_count": 10,
  "term_count": 9,
  "integration": { /* D238 章级 AI 整合结果 */ }
}
```

- `batchId = hash(排序后的所选文件集合)`；
- 相同文件集合重跑 → **替换该批次**（适合文件更新后只重识别该文件）；
- 不同文件集合 → **累加批次**；
- 顶层 `knowledge` 只做完全同名（忽略空白/大小写）的确定性合并，真正的近义合并交给 AI 整合；
- 新批次到来后，旧的 `integration.status=done` 自动标为 `stale`，必须重新整合后才能确认生效；
- 兼容旧数据：没有 `batches` 的旧 `.ai.json` 在读取时视为一个 legacy 批次。

### 2.2 第二层：AI 概念级整合（显式「AI 整合键」）

章级 `POST /materials/integrate {scope:"chapter", chap}`：
- 输入本章所有建议批次（若已有可用章级整合则以其为输入，避免重复整理）；
- 调用模型按概念含义合并，输出：
  - 规范名 `term`；
  - `aliases`（所有来源叫法）；
  - `chapters`、`topic`、`importance`；
  - `source_files`、`source_terms`、`evidence`；
  - 稳定 `id`（`kp-<hash>`；已有词表命中时沿用旧 id）；
  - 去重后的 `logic`；
- **无损兜底**：候选术语若未被模型输出的规范名/别名覆盖，代码确定性地补回为独立项，
  不静默丢点；
- 别名冲突保留先出现者，不静默改写教师已维护的规范词；
- 结果写回 `知识点清单.ai.json.integration`，仍**不生效**；
- 教师点「④ 确认生效」后，`知识点清单.md` 使用 `integration.knowledge`（有整合结果时），
  继续作为本章 `summary` 批阅依据。

课程级 `POST /materials/integrate {scope:"course"}`：
- 汇总所有有建议/已整合章节的候选；
- 按同一套概念级规则跨章合并；
- 写 `materials/_course/课程知识点.ai.json`（候选，不生效）。

### 2.3 第三层：课程知识点集合确认

`POST /materials/course-confirm {confirm, force?}`：

1. 教师先看全文预览；
2. 冻结：
   - `materials/_course/课程知识点.md`（教师可读主表）；
   - `materials/_course/课程知识点集合.json`（带 id/别名/章节/来源/证据的机器可读集合）；
3. 幂等同步 `<ws>/knowledge-terms.json` 受控词表：
   - 规范名/别名命中已有词条 → 合并 aliases/chapters/source_files/evidence；
   - **不覆盖**教师规范名、人工 topic、已有稳定 id、人工 source/count；
   - 新概念新增词条并带 `id/chapters/source_files/evidence`；
   - 别名归属冲突进入返回结果 `conflicts`，供教师核查；
4. 默认不覆盖已确认集合，需显式 `force`，并写 journal。

确认后的课程集合即为后续：
- 题目标签（`related`）的规范词来源；
- 学生作答步骤与知识点关联的稳定 id 来源；
- 课程内容/知识点关联分析、题目知识点关联分析、得失分分析的概念主键。

### 2.4 稳定 id 规则

- 新概念：`kp-<sha1(规范化 term)[:12]>`；
- 已命中教师词表（规范名或别名）→ **沿用词表中的 id**；
- 重复确认幂等：不新增重复概念，不改变既有 id；
- `term`、`aliases`、`chapters`、`source_files`、`evidence` 均落盘，便于追溯。

## 3. 目录与产物

```text
<ws>/materials/
  <chap>/
    知识点清单.ai.json          # v2：建议批次 + 章级 AI 整合候选
    知识点清单.md               # 教师确认后的本章生效清单（summary 批阅依据）
    知识点清单.journal.jsonl
  _course/
    课程知识点.ai.json          # 跨章 AI 整合候选（不生效）
    课程知识点.md               # 教师确认后的课程知识点主表
    课程知识点集合.json         # 冻结的机器可读集合（稳定 id / 溯源）
    课程知识点.journal.jsonl
<ws>/knowledge-terms.json        # 受控词表（确认课程集合后同步）
```

## 4. 接口 / CLI / PWA

### 4.1 引擎 API

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/materials/suggest` | 按选中文件生成建议批次并累加；响应含 batch/raw/merged 统计 |
| POST | `/materials/integrate` | `scope=chapter|course`；需 provider/model；只写候选 |
| GET | `/materials/course-knowledge?preview=1` | 课程候选/确认状态 + 全文预览 |
| POST | `/materials/course-confirm` | 必须 `confirm`；冻结并同步词表 |
| GET | `/materials/knowledge?chap=…` | 增加 `hasIntegration/integrationStatus/integratedTerms/raw*` |
| GET | `/materials/list` | 章节列表增加整合状态统计 |

### 4.2 CLI

```bash
assist materials suggest --chap chap04 --file _source/a.pptx
assist materials suggest --chap chap04 --file _source/b.pdf
assist materials integrate --chap chap04
assist materials confirm --chap chap04

assist materials integrate --course
assist materials course-show
assist materials course-confirm --confirm teacher:cli
```

### 4.3 PWA

- 「② AI 建议知识点」后明确显示：本批是**累加**还是**替换同文件批次**，
  以及本章批次/原始候选/术语级去重数；
- 新增「③ AI 整合去重（本章）」按钮；
- 「④ 确认生效」要求本章已完成 AI 整合；
- 新增「🌐 课程知识点集合（跨章节）」区域：
  - 「AI 整合全课程知识点」；
  - 「预览并确认课程集合」；
  - 显示候选概念数、原始候选数、已确认状态；
  - 确认弹窗展示全文并显式提示会同步 `knowledge-terms.json`。

## 5. 验收标准

| # | 场景 | 期望 |
|---|---|---|
| 1 | 先识别 A，再识别 B | A/B 两个批次都保留，不互相覆盖 |
| 2 | 同一文件集合重跑 | 只替换同 batchId 的旧批次，其他批次不动 |
| 3 | 不同叫法进入 AI 整合 | 合并为一个规范名，其他叫法进 aliases |
| 4 | 模型漏掉候选 | 确定性兜底补回，不静默丢点 |
| 5 | 章级确认 | 生效 md 使用整合结果；别名/证据保留 |
| 6 | 跨章重复概念 | 课程整合合并为一个概念，chapters 保留全部来源章 |
| 7 | 课程确认 | 冻结 md/json；受控词表新增/更新，幂等 |
| 8 | 重复确认 / 强制覆盖 | 默认拒绝覆盖；force 不产生重复词条、不改人工 id |
| 9 | 旧 `.ai.json` | 仍可读取并作为 legacy 批次整合 |
| 10 | 构建与测试 | engine pytest 全绿；PWA build 0 error |

## 6. 明确不做（本轮）

- 不做自动执行 AI 整合（必须教师显式点击，避免静默花费与静默改写）；
- 不改任何扣分规则；
- 不自动把课程集合覆盖到题库 `related`（后续关联分析项目读取词表/集合后再做映射）；
- 不做多父/任意深度知识图谱，仍沿用 D138 的章→主题两层；
- 不在本轮实现题目/作答步骤关联表本身，只提供稳定概念主键与受控词表。

## 7. 实施记录

### 7.1 引擎

- `files/materials.py`：
  - v2 建议批次、同文件集合 upsert、术语级并集；
  - `integrate_knowledge(scope=chapter|course)`、整合提示词、分块整合、
    无损兜底、别名冲突处理、稳定 id；
  - 章级确认自动优先使用 integration；
  - 课程候选/预览/冻结确认；
- `grading/vocab.py`：
  - `save_vocab` 保留 id/chapters/source_files/evidence/importance 等 D238 字段；
  - `merge_course_terms()` 幂等同步、保留人工规范名/id。
- `serve.py`：新增 integrate / course-knowledge / course-confirm，扩展列表与预览状态。
- `cli.py`：新增 `materials integrate`、`materials course-show`、`materials course-confirm`。

### 7.2 PWA

- `engineClient.ts`：新增类型与 3 个 API 封装；
- `MaterialsView.vue`：累加统计文案、章级「③ AI 整合去重」、课程级整合区与确认弹窗；
- `npm run build` 通过。

### 7.3 测试

- `engine/tests/test_d238_materials_knowledge_integration.py`：
  - 多文件批次累加 / 同 scope 替换；
  - 章级语义合并 + 别名/来源保留 + 漏项兜底；
  - 章级确认使用整合结果；
  - 跨章课程整合 + 词表同步 + 幂等；
  - 保留人工规范名/id；
  - serve integrate 路由 provider/model/scope 透传。
