# 04: `pi_runtime` 1:1 迁入原话掌握证据核验（`record_evidence`）与焦点切换（`move_focus`）工具

**Context & Contracts:** 实施前必读 [`../spec.md`](../spec.md) 与 [`../contracts.md`](../contracts.md)（特别是 §4.2 内部流事件与 `turn_result`、§5 `PublicToolCard` 与 `toolCards` 结构）。

**What to build:** 在 `student_agent/pi_runtime/` 中严格 1:1 迁移现有连续对话的原话掌握证据核验（`record_evidence`）与知识点焦点切换（`move_focus`）两个核心工具及对应的纯状态推进逻辑，同时补齐显式知识点导航（`next_point` / `previous_point`）和课后进入巩固（`continue_after_class`）的焦点选取与上下文组装。工具执行成功时实时产出脱敏 `tool_card` 流事件（`mastery_unlocked` 与 `focus_moved`），并将生成的微卡片列表写入本轮新增助手消息的 `toolCards` 字段中随 `turn_result` 返回。本工单专注 `pi_runtime` 纯 TypeScript 层实现与单测，不改前端页面。

**Blocked by:** 01: 搭建 `student_agent/pi_runtime` TypeScript 基础骨架、预算护栏与基础流式对话

**Status:** ready-for-agent

### 必读参考文件（Code Anchors）
- `student_agent/backend/teaching/continuous_dialogue.py`：逐行对照 `record_evidence`、`move_focus`、`_evidence`、`apply_evidence`、`_apply_point`、`_navigation_target`、`_resume_topic`、`_set_focus`、`_phase` 及 `assessment_history` 记录格式。
- `student_agent/backend/teaching/requirements.py`：逐行对照原话文本归一化、连续子串核验、多证据源归并以及要求/知识点状态晋升规则。
- `student_agent/backend/teaching/typed_state.py`：对照 `current`、`next_point`、`previous_point`、`can_skip_last`、课堂/课后完成判定及 `feedback` 计算所需字段不变性。
- `student_agent/backend/tests/test_continuous_dialogue.py`：对照其中针对 `record_evidence` 和 `move_focus` 的全部边界测试用例（导师讲过不算证据、跨消息累计原话、伪造 `message_id` 拒绝、复合要求缺子项拒绝、无 `skip_quote` 跳过未掌握点拒绝、课后恢复焦点等），在 TS 单测中逐一等价覆盖。

### 目标新增/修改路径
- `student_agent/pi_runtime/src/`（新增 `requirements.ts`、`typedState.ts`、`tools/recordEvidence.ts`、`tools/moveFocus.ts`，并接入回合执行器支持 `next_point`、`previous_point`、`continue_after_class`）
- `student_agent/pi_runtime/tests/`（新增覆盖 `test_continuous_dialogue.py` 中原话证据与焦点切换全场景的 `node --test` 单测）

### 验收清单
- [ ] `record_evidence` 严格校验 `message_id` 必须对应本会话真实学生消息（绝不能引用 `assistant` 消息）、`quote` 必须在对应学生消息中连续匹配；单次或跨轮学生累计证据确认要求后，准确更新 `requirement.status = "demonstrated"`、知识点 `status` 与 `assessment_history`
- [ ] `move_focus` 严格校验目标 `point_id` 属于本课（或合法置空）；当前焦点未掌握且非课后恢复回访时，必须校验本轮学生发言包含非空且精确匹配的 `skip_quote` 并设置 `focus.skipped = true`，否则向模型返回工具校验错误以触发模型重答
- [ ] 支持 `kind` 为 `next_point`、`previous_point`、`continue_after_class` 的焦点计算与上下文构造（与 `continuous_dialogue.py:L250-266` 行为一致）
- [ ] `record_evidence` 产生新达成要求时发出 `kind: "mastery_unlocked"` 的 `tool_card` 事件；焦点变化（含工具 `move_focus` 或显式 `next_point`/`previous_point`）时发出 `kind: "focus_moved"` 的 `tool_card` 事件；且最终 `turn_result.changes.messages` 中新增的助手消息准确携带 `toolCards` 数组

### 可执行验证命令
```powershell
Set-Location student_agent/pi_runtime
npm run build
npm test
```
