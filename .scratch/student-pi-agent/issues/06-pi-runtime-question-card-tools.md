# 06: `pi_runtime` 1:1 迁入题组卡三工具（发卡、提示标记、题卡证据评估）与调试轨迹输出

**Context & Contracts:** 实施前必读 [`../spec.md`](../spec.md) 与 [`../contracts.md`](../contracts.md)（特别是 §4.2 `debugTrace` 与 `turn_result`、§5 `PublicToolCard` 题卡脱敏约定）。

**What to build:** 在 `student_agent/pi_runtime/` 中严格 1:1 迁移现有连续对话剩余的 3 个题组卡工具（`show_question_card`、`mark_card_assisted`、`assess_card_evidence`）及题卡洗牌、判分与提交上下文构造逻辑，并在回合执行器中实现按请求 `debugTrace` 布尔标志控制是否输出 `debug_trace` 事件（含原始工具调用入参/出参、耗时及可选思考块）。本工单专注 `pi_runtime` 纯 TypeScript 层实现与单测。

**Blocked by:** 04: `pi_runtime` 1:1 迁入原话掌握证据核验（`record_evidence`）与焦点切换（`move_focus`）工具

**Status:** ready-for-agent

### 必读参考文件（Code Anchors）
- `student_agent/backend/teaching/continuous_dialogue.py`：逐行对照题卡提交前置判分（`L275-315`、`card_result`、`eligible_question_ids`、`card_quotes`）、`assess_card_evidence`（`L358-390`）、`mark_card_assisted`（`L392-400`）、`show_question_card`（`L422-448`）及助手消息挂载 `cardId` 逻辑（`L490-491`）。
- `student_agent/backend/teaching/question_cards.py`：逐行对照 `prepare_group`（单题 2–4 个不重复选项、随机/确定性洗牌后重算 `answer` 下标）、`grade`（选项下标合法性校验与判分记录）及 **`public_group`（防泄题脱敏规则：未提交作答的题目必须剔除 `answer` 与 `explanation`）**。
- `student_agent/backend/teaching/card_teaching.py`：对照 `pending_card`、`add_card`、`card_history` 及课堂/课后 `phase` 字段语义。
- `student_agent/backend/tests/test_continuous_dialogue.py` 与 `student_agent/backend/tests/test_question_cards.py`：对照题卡全场景测试（单题限制、未完成旧题卡禁止发新题、重显待做题卡、受提示题目从 `eligible_question_ids` 剔除、`unproven_parts` 非空不点亮掌握要求等）。

### 目标新增/修改路径
- `student_agent/pi_runtime/src/`（新增 `questionCards.ts`、`cardTeaching.ts`、`tools/showQuestionCard.ts`、`tools/markCardAssisted.ts`、`tools/assessCardEvidence.ts`，接入回合执行器题卡提交处理与 `debugTrace` 事件门控）
- `student_agent/pi_runtime/tests/`（新增覆盖题卡三工具、脱敏防泄题与 `debugTrace` 开关的 `node --test` 单测）

### 验收清单
- [ ] `show_question_card` 强制每次只允许发 1 道 2–4 个不重复选项的题目（系统洗牌并更新正确下标），有未完成题卡时传入新 `questions` 报错拒绝、省略 `questions` 重显待做题卡；发出的 `tool_card`（`kind: "question_card"`）使用 `public_group` 脱敏结构，**绝不泄露未作答的 `answer` 与 `explanation`**，且新增助手消息同时设置 `cardId = group.id`
- [ ] `mark_card_assisted` 仅允许标记当前待做题卡中尚未提交的题目 ID，并发出 `kind: "card_assisted"` 事件；被标记题目提交答对后不得进入 `eligible_question_ids`
- [ ] 提交题卡（`payload` 含 `cardId` 与 `answers`）时，先完成确定性判分并把 `card_result` 注入模型上下文；`assess_card_evidence` 仅允许引用 `eligible_question_ids` 中独立答对的题目，且仅在 `unproven_parts` 为空时点亮对应掌握要求并发出 `mastery_unlocked` 微卡片
- [ ] 当请求 `debugTrace: false`（默认）时，流中绝不出现任何 `debug_trace` 事件（哪怕工具刚生成了含 `answer` 的题卡）；仅当 `debugTrace: true` 时输出包含工具名、入参/出参、耗时及可选思考块的 `debug_trace` 事件

### 可执行验证命令
```powershell
Set-Location student_agent/pi_runtime
npm run build
npm test
```
