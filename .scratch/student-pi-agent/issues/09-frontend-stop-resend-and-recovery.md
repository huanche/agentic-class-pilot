# 09: 前端“停止生成”交互、防 409 版本同步回填重发与断网自动恢复

**Context & Contracts:** 实施前必读 [`../spec.md`](../spec.md) 与 [`../contracts.md`](../contracts.md)（特别是 §3.2 显式停止响应契约、§6 缝 3 验证说明）。

**What to build:** 在学生端前端完整落地流式生成期间的“停止”按钮交互、取消后的状态版本同步与输入框原话回填，以及意外断网/刷新后的自动恢复。学生在导师流式回复或刚弹出微卡片/题卡途中点击“停止”时，前端调用 `/abort`：若返回 `cancelled`，立即用返回的 `sessionView` 将本地 `stateVersion` 更新至 `V + 1`、清空 `localStorage` 待定命令缓存、撤回界面上本轮未落库的半截气泡与临时卡片、将学生原话回填进输入框（保留未发出的草稿优先级保护），并在学生修改重发时生成全新 `commandId`，彻底消灭重发 `409` 错误；若返回 `completed`（极限撞车已落库）则直接展示完整回复不回填；若仅发生网络中断或按 F5 刷新页面，则自动衔接现有待定命令轮询恢复最终落库结果。

**Blocked by:** 07: 前端题组卡流式提交闭环与服务端防剧透开发调试面板, 08: 后端与平台层主动“停止生成（`/abort`）”原子回滚、落库并发幂等与断流继续落库

**Status:** ready-for-agent

### 必读参考文件（Code Anchors）
- `student_agent/frontend/src/integration/session-commands.mjs`：重点查看 `localStorage` 键 `student_pending_command:{userId}:{sid}` 的存取与清理（`L14-25`）、`observe(view)` 版本单调性保护（`L39-46`）、`409` 错误清理逻辑（`L94-99`）及 `/commands/{id}/status` 轮询恢复（`L105-116`）。
- `student_agent/frontend/src/integration/learning-session.mjs` 与 `student_agent/frontend/src/components/StudentApp.js`：查看 `send`（`L308-321`）、`draftKey` 输入框本地草稿保存（`L93-103`）、发送按钮（`L443-446`）与乐观学生消息 `optimistic`（`L72-75`）。
- `student_agent/frontend/tests/unit/session-commands.test.mjs`、`session-recovery.test.mjs` 与 `student_agent/frontend/tests/e2e/commands.spec.js`：参考现有前端命令状态机单测与浏览器恢复 E2E 用例。

### 目标新增/修改路径
- `student_agent/frontend/src/integration/session-commands.mjs`、`learning-session.mjs`
- `student_agent/frontend/src/components/StudentApp.js`、`student_agent/frontend/src/app/globals.css`
- `student_agent/frontend/tests/unit/session-commands.test.mjs`（补充流式停止、`V + 1` 版本同步、撞车 `completed` 保留、网络闪断自动切换 `/status` 恢复单测）
- `student_agent/frontend/tests/e2e/commands.spec.js`（补充浏览器点“停止”撤回半截文字/临时卡片、回填输入框、立即改词再次发送 `200` 成功无 `409`、以及刷新恢复 E2E 测试）

### 验收清单
- [ ] 任一流式教学命令进行中，输入区发送按钮切换为明确的“停止”按钮（支持鼠标点击与无障碍标签）
- [ ] 点击“停止”返回 `status: "cancelled"` 时：界面立即撤回乐观学生气泡、半截导师回复及本轮临时弹出的微卡片/题卡；若是文字作答则将原文本回填到输入框并同步 `localStorage` 草稿；本地 `stateVersion` 推进至 `sessionView.stateVersion`（`V + 1`），`student_pending_command` 缓存清空
- [ ] **必测防坑项**：点击“停止”后，学生在回填文字末尾追加几个字并立即点击发送，前端分配全新 `commandId` 并携带 `expectedStateVersion = V + 1`，请求一次成功并正常流式回复，**绝不触发 `409 VERSION_CONFLICT` 或 `COMMAND_CANCELLED`**
- [ ] 点击“停止”时若后端返回 `status: "completed"`（最后一毫秒已落库），界面直接渲染已落库的完整回复与卡片，**不**把原话回填输入框
- [ ] 流式读取中途若遭遇网络闪断或按 F5 刷新（非用户点“停止”），前端不调用 `/abort`，自动回退到 `/commands/{id}/status` 状态轮询或会话恢复，最终拿到完整落库回复

### 可执行验证命令
```powershell
Set-Location student_agent/frontend
npm run test:unit
npm run build
npm run test:e2e
```
