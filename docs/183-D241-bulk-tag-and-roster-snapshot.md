# D241：批量手动打 tag 与成绩/roster 快照一致性

> 日期：2026-12-04
> 状态：已完成
> 关联：`docs/112-D168-metrics-and-snapshot.md`、`docs/182-D240-class-grade-job-visibility.md`

## 0. 问题

教师在「班级与标签 → 标签预览」里使用「批量打 tag」后，担心刷新作业包快照时：

1. 批量打的 tag 是否会被记入 `roster-tags/<packId>.json`；
2. 后续「重算并自动切分」会不会把手动批量 tag 覆盖掉。

## 1. 检查结论

这里确实有缺陷：

- 逐生下拉调用的是 `roster.setManualTag()`，会设置 `manualTag=true`；
- **批量打 tag 却直接执行 `roster.students[idx].tag = batchTag`**，绕过了 `setManualTag()`：
  - `manualTag` 仍为 `false`；
  - 下一次自动切分会把刚批量打的手动 tag 覆盖；
  - 导出 task package 的 `special_tag_cfg` 不会包含这些学生；
  - 快照只能看到当时数组里的 tag 值，且缺少“手动覆盖”来源标记。
- 手动 tag 改动后也没有提示当前作业包快照是否已经过期。

## 2. 修复

1. 批量打 tag 改为调用 `roster.setManualTag()`，与逐生下拉完全同语义；新增学生同样置手动覆盖。
2. tag 变更后的快照同步策略：
   - 未关联作业包：只更新当前 roster，不写快照；
   - 已关联但快照尚不存在：立即冻结一份，包含刚打的 tag；
   - 已存在快照：**不自动覆盖**（保护历史可复现性），但显示明确提示，教师可点「🔄 刷新快照」同步。
3. 「刷新快照」payload 明确使用当前 roster 的 `tag`，并额外记录 `composite`、`manualTag`、`punish`。
4. 引擎 `_norm_rows()` 保留 `manualTag/punish` 来源字段；旧快照不带这些字段时仍兼容。
5. 逐生改 tag 与 punish 勾选同样触发快照同步/过期提示。

## 3. 验收

| # | 场景 | 期望 |
|---|---|---|
| 1 | 批量给 A/B 打 `innovation` | A/B 的 `manualTag=true` |
| 2 | 批量后点「重算并自动切分」 | A/B 的 `innovation` 不被覆盖 |
| 3 | 未关联作业包 | 仅更新 roster |
| 4 | 已关联且尚无快照 | 自动冻结，快照 tag = 批量 tag |
| 5 | 已有关联快照 | 不自动覆盖，提示点「🔄 刷新快照」 |
| 6 | 点「🔄 刷新快照」 | 快照记录当前 tag、manualTag、综合分 |
| 7 | 旧快照无 manualTag 字段 | 正常读取，不受影响 |

## 4. 测试

- `app/tests/selfcheck-d241-bulk-tag-snapshot.mjs`
- `engine/tests/test_d241_bulk_tag_snapshot.py`
- 回归：`engine/tests/test_d168_snapshots.py`
