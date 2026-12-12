# 07: 前端题组卡流式提交闭环与服务端防剧透开发调试面板

**Context & Contracts:** 实施前必读 [`../spec.md`](../spec.md) 与 [`../contracts.md`](../contracts.md)（特别是 §2 `STUDENT_AGENT_DEBUG_TRACE` 门控规则、§3.1 题卡提交载荷与 `debug_trace` 事件、§5 题卡与微卡片约定）。

**What to build:** 将 `06` 的题组卡三工具与 `debug_trace` 完整接通到 Python 服务端门控与前端讨论页界面。导师流式发卡时，前端在消息时间线实时弹出无剧透可交互题组卡；学生在课堂或课后点选选项并点击提交后，统一走流式 SSE 通道，立即查看判分与解析并实时流式接收导师后续追问或切点反馈。同时在 Python 服务端按 `ENVIRONMENT != "production"` 且 `STUDENT_AGENT_DEBUG_TRACE=true` 严格门控 `debugTrace`，并在前端提供仅在服务端开启调试时可见的可折叠开发调试抽屉。

**Blocked by:** 05: 切点/课后流式接入、教学微卡片前端渲染与 F5 刷新持久化, 06: `pi_runtime` 1:1 迁入题组卡三工具（发卡、提示标记、题卡证据评估）与调试轨迹输出

**Status:** ready-for-agent

### 必读参考文件（Code Anchors）
- `student_agent/backend/session/command_runtime.py`：查看题卡提交参数校验（`L77-90`，校验 `cardId`、`answers` 与 `question_cards.grade`）及向 `pi_runtime` 传参逻辑；在此实现服务端 `debugTrace` 门控布尔计算（`os.environ.get("ENVIRONMENT") != "production"` 且 `STUDENT_AGENT_DEBUG_TRACE` 为 `"1"`/`"true"`，绝不信任客户端传入的任何 debug 参数）。
- `student_agent/frontend/src/components/QuestionGroup.js` 与 `StudentApp.js`：查看 `conversationTimeline`（`L11-34`）、`submitCard`（`L276-288`）及 `QuestionGroup` 渲染与禁用条件（`L431-438`）。
- `student_agent/frontend/tests/e2e/question-cards.spec.js`：参考现有题组卡浏览器端到端测试。

### 目标新增/修改路径
- `student_agent/backend/session/command_runtime.py`（接通题卡流式提交与服务端 `debugTrace` 硬门控）
- `student_agent/backend/tests/test_pi_streaming_commands.py`（补充题卡流式提交、生产态强制剥离 `debug_trace` 防泄题测试）
- `student_agent/frontend/src/components/StudentApp.js`、`QuestionGroup.js`、新增开发调试抽屉组件 `DebugTraceDrawer.js`（或同目录组件）及 `globals.css`
- `student_agent/frontend/src/integration/learning-session.mjs`
- `student_agent/frontend/tests/e2e/question-cards.spec.js`（或新增流式题卡 + 调试面板 E2E 用例）

### 验收清单
- [ ] 流式生成期间收到 `tool_card`（`kind: "question_card"`）时，消息流实时渲染可点击题组卡，网络 SSE 包与 DOM 中在提交前均不含 `answer` 和 `explanation`；回合 `completed` 后与 `SessionView.questionGroups` 无缝对齐不重复渲染
- [ ] 学生在课堂讨论页与课后巩固页提交题卡答案统一走 `POST /api/session/{sid}/commands/stream`，提交后题卡展示判分与解析，导师紧随其后的讲解、掌握徽章或切点微卡片逐帧流式呈现
- [ ] 服务端安全红线验证：当 `ENVIRONMENT=production` 或未开启 `STUDENT_AGENT_DEBUG_TRACE` 时，即使浏览器 URL 带 `?debug=1` 或请求头带任意参数，服务端 SSE `accepted.debugEnabled` 必为 `false` 且绝不下发 `debug_trace` 事件，前端不显示调试面板入口
- [ ] 当非生产环境开启 `STUDENT_AGENT_DEBUG_TRACE=true` 时，前端显示可开关的开发调试抽屉，可清晰查看每轮 `tool_call` / `tool_result` 原始载荷与耗时

### 可执行验证命令
```powershell
Set-Location student_agent/pi_runtime; npm run build; Set-Location ../..
python -m pytest -q student_agent/backend/tests/test_pi_streaming_commands.py
Set-Location student_agent/frontend
npm run test:unit
npm run build
npm run test:e2e
```
