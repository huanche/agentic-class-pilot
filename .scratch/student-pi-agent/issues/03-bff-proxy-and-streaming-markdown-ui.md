# 03: 平台 Cookie BFF 流式透传与网页讨论页流式 Markdown 上线

**Context & Contracts:** 实施前必读 [`../spec.md`](../spec.md) 与 [`../contracts.md`](../contracts.md)（特别是 §1.2 前端新增依赖规范、§3.1 流式命令路由与 SSE 事件契约、§6 缝 2/缝 3 验证说明）。

**What to build:** 打通从学生浏览器经 `platform` Cookie BFF 到 `student_agent` 流式端点的端到端链路，并升级学生端前端讨论页的文字流式渲染。在平台 BFF 注册 `POST /api/session/{sid}/commands/stream`，复用全部现有 Cookie/CSRF/课程选课与发布校验，采用隔离/扩容连接池无缓冲逐块透传 SSE；在学生端前端接入携带 `X-CSRF-Token` 的 `POST` `fetch` `ReadableStream` 流式客户端与带严格 XSS 净化的流式 Markdown 渲染组件，使学生点击“进入复述与讨论”及发送课堂/课后文字回答时实时逐字呈现排版清晰的 Markdown 回复。

**Blocked by:** 02: Python 子进程动态端口自愈托管与学生端流式命令原子接单落库

**Status:** ready-for-agent

### 必读参考文件（Code Anchors）
- `platform/backend/app/api/routes/student_learning.py`：查看 `forward`（`L62-102`）与路由注册表（`L115-137`），对齐请求体校验（拦截伪造 `userId`/`role` 等字段）、`scope` 查询与 `course_access` 权限检查。
- `platform/backend/app/services/student_learning_gateway.py`：查看 `_client`（`max_connections=50`）与 `student_request` 鉴权头注入逻辑，新增流式请求方法（上游非 200 时直接透传 JSON 错误状态码；上游 200 时用 `StreamingResponse` 逐块产出并附带防压缩头）。
- `platform/backend/tests/unit/test_student_reset_routes.py`：参考平台侧学生会话路由单测写法。
- `student_agent/frontend/src/integration/session-http.mjs`、`session-commands.mjs`、`learning-session.mjs`：查看 `X-CSRF-Token` 注入、命令提交状态机与视图订阅通知机制。
- `student_agent/frontend/src/components/StudentApp.js`：查看 `goDiscussion`、`send`（`L302-321`）与聊天消息列表渲染（`L425-446`）。

### 目标新增/修改路径
- `platform/backend/app/api/routes/student_learning.py`、`platform/backend/app/services/student_learning_gateway.py`
- `platform/backend/tests/unit/test_student_streaming_routes.py`（新增缝 2 测试）
- `student_agent/frontend/package.json`、`student_agent/frontend/package-lock.json`
- `student_agent/frontend/src/components/`（新增流式安全 Markdown 渲染组件，更新 `StudentApp.js`）
- `student_agent/frontend/src/integration/session-http.mjs`、`session-commands.mjs`、`learning-session.mjs`
- `student_agent/frontend/tests/unit/` 与 `student_agent/frontend/tests/e2e/`（新增流式消费与 Markdown/XSS 净化用例）

### 验收清单
- [ ] 平台 BFF `POST /api/session/{sid}/commands/stream` 完整校验 Cookie、CSRF、会话归属与选课发布资格；未通过或学生端返回前置 409/422/503 JSON 错误时原样返回 HTTP 状态码与公开错误结构
- [ ] 平台 BFF 对 `200 text/event-stream` 无缓冲逐块透传，独立配置或扩容流式连接池上限，输出 `Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-store, no-cache, no-transform`、`X-Accel-Buffering: no`
- [ ] 前端点击“进入复述与讨论”（`start_discussion`）及发送文字消息（`submit_answer` / `postclass_answer`）走流式端点，逐帧增量刷新当前正在生成的导师气泡，收到 `completed` 后无缝合并权威 `sessionView`；`finish` 与 `reset_lesson` 仍走原同步 JSON 端点
- [ ] 流式与历史导师消息均支持容忍半闭合语法的 Markdown 渲染（代码、列表、加粗等），且对 `<script>`、`onerror=`、`javascript:` 链接等恶意内容完成严格 XSS 拦截
- [ ] 流中收到 `event: error` 时立即退出等待态、同步返回的 `stateVersion` 并展示错误提示，绝不卡死在输入动画中

### 可执行验证命令
```powershell
.\platform\.venv\Scripts\python.exe -m pytest -q platform/backend/tests/unit/test_student_reset_routes.py platform/backend/tests/unit/test_student_streaming_routes.py
Set-Location student_agent/frontend
npm run test:unit
npm run build
npm run test:e2e
```
