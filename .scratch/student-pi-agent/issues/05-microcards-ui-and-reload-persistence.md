# 05: 切点/课后流式接入、教学微卡片前端渲染与 F5 刷新持久化

**Context & Contracts:** 实施前必读 [`../spec.md`](../spec.md) 与 [`../contracts.md`](../contracts.md)（特别是 §3.1 流式命令类型、§5 `toolCards` 快照持久化与 `SessionView` 投影约定）。

**What to build:** 将 `04` 实现的掌握证据确认、知识点切换、侧栏“上/下一个知识点”及课后“继续巩固”完整接通到 Python 落库层与前端讨论页界面。学生在讨论页（含课堂与课后）作答点亮掌握要求或切换知识点时，聊天框实时渲染清晰的“✨ 已点亮掌握要求”和“🔀 知识点切换”教学微卡片并同步侧栏进度；微卡片通过 `snapshot.messages[].toolCards` 随会话快照持久化，确保按 F5 刷新页面、重新登录进入课时、或在结束反馈页展开“查看历史会话与题卡”时，所有教学微卡片原位完整重现。

**Blocked by:** 03: 平台 Cookie BFF 流式透传与网页讨论页流式 Markdown 上线, 04: `pi_runtime` 1:1 迁入原话掌握证据核验（`record_evidence`）与焦点切换（`move_focus`）工具

**Status:** ready-for-agent

### 必读参考文件（Code Anchors）
- `student_agent/backend/session/command_runtime.py` 与 `student_agent/backend/session/service.py`：查看 `next_point`、`previous_point`、`continue_after_class` 校验与 `state(session)`（`L281-315`）对 `messages` / `postclassMessages` 的输出投影。
- `student_agent/backend/infrastructure/persistence.py`（`L177-212`）、`student_agent/backend/evidence/records.py`（`L331-360`）、`student_agent/backend/internal_platform.py`（`L265-297`）：确认 `message["toolCards"]` 随 `student_sessions.snapshot` 保存且不影响 `student.student_messages` SQL 表写入、证据校验与平台聊天记录读取；必要时在 `student_agent/backend/tests/conftest.py` 的 `without_trace` 中兼容 `"toolCards"`。
- `student_agent/frontend/src/components/StudentApp.js`：查看 `conversationTimeline`（`L11-34`）、`navigatePoint`（`L265-274`）、`openPostclass`（`L344`）、课堂/课后消息列表渲染（`L425-440`）与结束反馈页历史记录渲染（`L466-477`）。

### 目标新增/修改路径
- `student_agent/backend/session/command_runtime.py`、`student_agent/backend/tests/conftest.py`（如 `without_trace` 需补充 `"toolCards"`）
- `student_agent/backend/tests/test_pi_streaming_commands.py`（补充切点、课后巩固与 `toolCards` PostgreSQL 落库/恢复断言）
- `student_agent/frontend/src/components/`（新增教学微卡片组件，接入 `StudentApp.js` 实时流、F5 恢复视图与历史会话列表）、`student_agent/frontend/src/app/globals.css`
- `student_agent/frontend/src/integration/learning-session.mjs`
- `student_agent/frontend/tests/unit/` 与 `student_agent/frontend/tests/e2e/`（新增微卡片实时渲染与 F5 刷新/历史回看保留测试）

### 验收清单
- [ ] 前端点击侧栏“上一个/下一个知识点”（`previous_point` / `next_point`）与反馈页“继续巩固 / 与 AI 自由提问”（`continue_after_class`）全部走 `POST /api/session/{sid}/commands/stream` 流式通道
- [ ] 流式收到 `tool_card`（`mastery_unlocked`、`focus_moved`）时，聊天时间线实时展示对应教学微卡片，回合 `completed` 后平滑切换为快照持久化数据无闪烁、无重复渲染
- [ ] PostgreSQL `student` 表结构零改动；`learning_records.validate` 与 `internal_platform.py` 聊天记录接口回归 100% 正常
- [ ] 浏览器按 F5 刷新页面恢复课堂，以及结束本课后在反馈页展开“查看历史会话与题卡”时，`mastery_unlocked` 与 `focus_moved` 微卡片均在原消息位置准确显示

### 可执行验证命令
```powershell
Set-Location student_agent/pi_runtime; npm run build; Set-Location ../..
python -m pytest -q student_agent/backend/tests/test_pi_streaming_commands.py
Set-Location student_agent/frontend
npm run test:unit
npm run build
npm run test:e2e
```
