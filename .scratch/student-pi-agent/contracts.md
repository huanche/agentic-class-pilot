# Shared Technical Contracts: 学生端 `pi-agent` 骨架集成

本文件是 [spec.md](spec.md) 与 `issues/01..10.md` 跨工单共享的**唯一技术契约锚点**。所有子工单必须严格按本文件规定的路径、包名、HTTP 路由、内部 IPC 协议、环境变量、JSONB 字段名及测试命令实现，禁止自行改名或分叉协议。

---

## 1. 目录位置、包管理器与新增依赖规范

### 1.1 TypeScript `pi-agent` 运行时包（`student_agent/pi_runtime/`）
- **固定目录**：`student_agent/pi_runtime/`
- **包管理器**：**`npm`**（提交 `package.json` 与 `package-lock.json`，与 `student_agent/frontend/` 及 `scripts/local_dev.py` 保持一致；生产启动直接运行编译产物 `node dist/server.js`，不依赖运行时 TS 转译器）。
- **核心依赖包（已在 npm 实测核验可用版本）**：
  - `@earendil-works/pi-ai`: `^1.8.0`（`earendil-works/pi` 现行正式发布包，替代旧 `@mariozechner/*` `0.73.x`）
  - `@earendil-works/pi-agent-core`: `^1.8.0`
  - `@earendil-works/pi-schema`: `^1.8.0`
- **开发与测试依赖**：`typescript`、`@types/node`；单测直接使用 Node 22+ 内置 `node --test`（编译后运行 `node --test dist/tests/*.test.js` 或配合轻量 loader），不引入庞大测试框架。
- **安全红线**：严禁安装或导出 `@earendil-works/pi-coding-agent` 中的 `bash`、`read`、`write`、`edit` 宿主机工具。

### 1.2 学生端前端依赖（`student_agent/frontend/`）
- **包管理器**：**`npm`**（更新 `student_agent/frontend/package.json` 与 `package-lock.json`）。
- **允许新增的依赖**：用于流式 Markdown 渲染与 XSS 安全净化的轻量标准库（例如 `react-markdown` + `remark-gfm` 纯 React AST 渲染且禁用原始 HTML，或 `marked` + `dompurify`）。严禁使用未净化的 `dangerouslySetInnerHTML`。

### 1.3 Python 依赖（`student_agent/backend/requirements.txt` 与 `platform/`）
- 首期保留 `student_agent/backend/requirements.txt` 现有依赖（供 `student_agent/backend/content/knowledge.py` 继续执行课前知识点提取），无需新增第三方 Python 包（复用已有 `fastapi`、`httpx`、`psycopg`、`pydantic`）。

---

## 2. 环境变量清单（统一命名）

| 变量名 | 作用与默认值 | 读取方 |
| :--- | :--- | :--- |
| `STUDENT_AGENT_API_KEY` | 模型 API Key（回退读取 `LLM_API_KEY`、`AGENT_LLM_API_KEY`） | Python & `pi_runtime` |
| `STUDENT_AGENT_BASE_URL` | OpenAI 兼容模型基址（回退 `LLM_BASE_URL`、`AGENT_LLM_BASE_URL`，默认 `https://api.deepseek.com/v1`） | Python & `pi_runtime` |
| `STUDENT_AGENT_MODEL` | 模型 ID（回退 `LLM_MODEL`、`AGENT_LLM_MODEL`，默认 `deepseek-v4-flash`） | Python & `pi_runtime` |
| `STUDENT_AGENT_ENABLE_THINKING` | 是否开启底层模型深度思考；默认 `"false"`（仅在设为 `"1"` 或 `"true"` 时开启，默认显式传 `thinking: {"type": "disabled"}`） | `pi_runtime` |
| `STUDENT_AGENT_DEBUG_TRACE` | 服务端调试轨迹门控开关；默认 `"false"`。**仅当 `ENVIRONMENT != "production"` 且 `STUDENT_AGENT_DEBUG_TRACE` 为 `"1"`/`"true"` 时**，服务端才允许向 SSE 流输出 `debug_trace` 事件 | Python -> `pi_runtime` |
| `STUDENT_PI_RUNTIME_URL` | 开发态可选覆盖：指向外部独立启动的 `pi_runtime` 地址（如 `http://127.0.0.1:8799`）；未设置时由 Python `lifespan` 自动拉起子进程 | Python |
| `STUDENT_PI_RUNTIME_TOKEN` | 配合 `STUDENT_PI_RUNTIME_URL` 使用的开发态共享密钥；自动托管模式下由 Python 在内存中随机生成并经子进程环境变量 `PI_RUNTIME_TOKEN` 注入 | Python & `pi_runtime` |

---

## 3. 对外 HTTP / SSE 路由与载荷契约（浏览器 ↔ 平台 BFF ↔ 学生端 Python）

### 3.1 流式教学命令端点
- **路径**（平台 BFF `platform/backend/app/api/routes/student_learning.py` 与学生端 `student_agent/backend/main.py` 同路径）：
  `POST /api/session/{sid}/commands/stream`
- **请求头**：浏览器请求携带平台登录 Cookie 与 `X-CSRF-Token`；平台 BFF 校验通过后按 `student_learning_gateway.py` 既有规范替换为 `X-Platform-Learning-Key`、`X-Platform-User-Id`、`X-Platform-Course-Id`、`X-Platform-Protocol: platform-cookie-v1`、`X-Request-Id` 转发至学生端。
- **请求体 JSON**（100% 复用现有 `CommandRequest` 字段）：
  ```json
  {
    "commandId": "uuid-or-token",
    "type": "start_discussion | submit_answer | postclass_answer | next_point | previous_point | continue_after_class",
    "payload": {},
    "expectedStateVersion": 3,
    "contentGeneration": 0
  }
  ```
  - 文字作答 `payload`: `{ "text": "...", "taskId": "..." }`（兼容连续对话下 `taskId` 可选/匹配逻辑）
  - 题卡提交 `payload`: `{ "cardId": "...", "answers": { "q1": 0 }, "taskId": "..." }`
  - `next_point` / `previous_point` `payload`: `{ "taskId": "..." }`（或连续对话兼容空对象/当前 `taskId`）
  - `start_discussion` / `continue_after_class` `payload`: `{}`
- **非模型确定性命令保持原端点不变**：`finish` 与 `reset_lesson` 继续请求原有的 `POST /api/session/{sid}/commands`（及 `/reset`）。
- **响应协议（双层错误契约）**：
  1. **流建立前失败**（鉴权 401/403、会话不存在 404/410、版本/占用冲突 409 `VERSION_CONFLICT` / `COMMAND_BUSY` / `COMMAND_CANCELLED` / `TASK_CHANGED`、参数错误 422 `INVALID_PAYLOAD`、子进程重启中 503 `MODEL_UNAVAILABLE`）：直接返回对应 **HTTP 非 200 状态码 + JSON `{ "detail": "...", "code": "...", "requestId": "..." }`**。
  2. **流建立成功**（前置校验与单事务 `accept + claim` 已完成，数据库 `state_version` 已从 `V` 升为 `V + 1`）：返回 `200 OK`，响应头必须包含：
     - `Content-Type: text/event-stream; charset=utf-8`
     - `Cache-Control: no-store, no-cache, no-transform`
     - `X-Accel-Buffering: no`
  3. **标准 SSE 帧格式**：每个事件编码为 `event: <eventName>\ndata: <singleLineJson>\n\n`，事件集合严格固定为：
     - `event: accepted` → `{ "commandId": "...", "stateVersion": 4, "debugEnabled": false }`（`stateVersion` 为接单后的 `V + 1`）
     - `event: text_delta` → `{ "commandId": "...", "delta": "..." }`
     - `event: tool_card` → `{ "commandId": "...", "card": PublicToolCard }`
     - `event: debug_trace` → `{ "commandId": "...", "kind": "thinking" | "tool_call" | "tool_result", "toolName"?: "...", "payload": ..., "durationMs"?: 120 }`（仅服务端门控开启时下发）
     - `event: completed` → `{ "commandId": "...", "appliedStateVersion": 5, "sessionView": { ... } }`（CAS 落库完成后的 `V + 2` 权威视图）
     - `event: aborted` → `{ "commandId": "...", "status": "cancelled" | "completed", "sessionView": { ... } }`
     - `event: error` → `{ "commandId": "...", "code": "MODEL_UNAVAILABLE | MODEL_TIMEOUT | ...", "detail": "...", "retryable": true, "stateVersion": 4, "sessionView": { ... } }`

### 3.2 显式停止生成端点
- **路径**（平台 BFF 与学生端同路径）：
  `POST /api/session/{sid}/commands/{command_id}/abort`
- **请求体 JSON**：`{}`
- **响应 JSON（`200 OK`，幂等）**：
  ```json
  {
    "commandId": "...",
    "status": "cancelled",
    "appliedStateVersion": null,
    "sessionView": { "sessionId": "...", "stateVersion": 4, "..." : "..." }
  }
  ```
  - 若加锁时该命令恰好已在数据库完成落库（`completed`），幂等返回 `"status": "completed"`、`"appliedStateVersion": 5` 及最新 `sessionView`。

---

## 4. Python ↔ TypeScript `pi_runtime` 内部 IPC 契约（一次定死）

### 4.1 进程启动握手与鉴权
- Python 子进程托管器启动命令：`node dist/server.js`，注入环境变量 `PI_RUNTIME_HOST=127.0.0.1`、`PI_RUNTIME_PORT=0`、`PI_RUNTIME_TOKEN=<32字节随机hex>` 及模型环境变量。
- `pi_runtime` 监听成功后，在 `stdout` 输出单行握手 JSON：
  `{"event":"pi_runtime_ready","host":"127.0.0.1","port":54321}`
- 所有后续内部 HTTP 请求必须携带：
  - `X-Pi-Runtime-Token: <token>`（不匹配一律返回 `403`）
  - `X-Request-Id`、`X-Session-Id`、`X-Command-Id`（供 `pi_runtime` 输出单行 JSON 结构化日志）

### 4.2 内部端点清单（工单 01 即一次性建齐路由骨架）
1. **`GET /health`** → `200 { "ok": true }`
2. **`POST /v1/turns/stream`**
   - **请求 JSON**：
     ```json
     {
       "commandId": "...",
       "sessionId": "...",
       "kind": "start_discussion | submit_answer | postclass_answer | next_point | previous_point | continue_after_class",
       "phase": "video | discussion | done",
       "postclassStage": null,
       "dialogue": { "..." : "..." },
       "messages": [ { "..." : "..." } ],
       "studentMessageId": "...",
       "payload": {},
       "debugTrace": false
     }
     ```
   - **响应流（`200 text/event-stream` 标准 SSE 帧）**：
     - `event: text_delta` → `{ "delta": "..." }`
     - `event: tool_card` → `{ "card": PublicToolCard }`
     - `event: debug_trace` → `{ "kind": "thinking" | "tool_call" | "tool_result", "toolName"?: "...", "payload": ..., "durationMs"?: 12 }`（仅当请求 `debugTrace === true` 时发出）
     - `event: turn_result`（正常结束最后一帧，供 Python 执行 `commands.complete` CAS 落库） →
       ```json
       {
         "changes": {
           "phase": "discussion",
           "postclassStage": null,
           "dialogue": { "..." : "..." },
           "messages": [ { "role": "assistant", "text": "...", "pointId": "...", "phase": "...", "cardId": "...", "toolCards": [] } ],
           "feedback": null
         }
       }
       ```
     - `event: turn_aborted` → `{ "reason": "aborted" }`
     - `event: turn_error` → `{ "code": "MODEL_UNAVAILABLE | MODEL_TIMEOUT | INVALID_ACTION | INVALID_PAYLOAD", "detail": "...", "retryable": true }`
3. **`POST /v1/turns/{commandId}/abort`**
   - 触发对应运行中回合的 `AbortController` / `agent.abort()`，幂等返回 `200 { "ok": true, "aborted": true | false }`（工单 `01` 即预留该路由与 `AbortController` 注册表，工单 `08` 直接在 Python 侧接入调用，无需重构 TS 协议）。

---

## 5. JSONB 快照与 `SessionView` 持久化字段约定

- **消息级微卡片字段名**：固定使用小驼峰 **`toolCards`**（`list[PublicToolCard]`），挂载在 `session["messages"]` 数组的 `role == "assistant"` 消息字典上（随 `student.student_sessions.snapshot` JSONB 持久化）。
- **`PublicToolCard` 联合结构**：
  1. 掌握要求点亮卡：`{ "id": "tc_...", "kind": "mastery_unlocked", "pointId": "...", "pointTitle": "...", "requirementIds": ["..."], "summaries": ["..."] }`
  2. 交互题组卡通知：`{ "id": "tc_...", "kind": "question_card", "cardId": "...", "group": PublicQuestionGroup }`（必须复用 `question_cards.public_group` 脱敏规则：未作答题目严禁含 `answer` 与 `explanation`；且消息对象同时保留原 `message["cardId"] = group["id"]` 以兼容现有时间线与题卡视图）
  3. 知识点焦点切换卡：`{ "id": "tc_...", "kind": "focus_moved", "fromPointId": "...|null", "fromPointTitle": "...|null", "toPointId": "...|null", "toPointTitle": "...|null", "skipped": false }`
  4. 题卡提示标记卡：`{ "id": "tc_...", "kind": "card_assisted", "cardId": "...", "questionIds": ["..."] }`
- **`SessionView` 投影**：`student_agent/backend/session/service.py` 中的 `state(session)` 原样输出 `messages` 与 `postclassMessages` 列表中的 `toolCards` 字段；`student_agent/backend/tests/conftest.py` 中的 `without_trace` 如遇旧断言需要，可将 `"toolCards"` 列入忽略元数据集合以保持旧纯文本快照测试兼容；**严禁修改 PostgreSQL `student` schema 下的任何 SQL 表结构**。

---

## 6. 统一验证命令与测试环境前置说明

所有工单执行验证时，在仓库根目录（`.orca/worktrees/agentic-class-pilot-running/pi-agent集成`）按以下方式运行：

1. **基线前置检查（工单 01 必查）**：
   - 确认 `student_agent/backend/teaching/continuous_dialogue.py` 在初始状态下包含完整 5 个工具（`record_evidence`、`assess_card_evidence`、`mark_card_assisted`、`move_focus`、`show_question_card`）。
2. **TypeScript `pi_runtime` 编译与单测**：
   ```powershell
   Set-Location student_agent/pi_runtime
   npm run build
   npm test
   ```
3. **缝 1：学生端 Python 后端单测与隔离 PostgreSQL 集成测试**：
   - Python 解释器：优先使用 `.\student_agent\.venv\Scripts\python.exe`（若未创建则可用 `.\platform\.venv\Scripts\python.exe` 并确认已安装 `student_agent/backend/requirements.txt`）。
   - 离线/纯逻辑与模块结构测试：
     ```powershell
     python -m pytest -q student_agent/backend/tests/test_module_layout.py
     python -m pytest -q student_agent/backend/tests
     ```
   - 真实 PostgreSQL 事务/并发/恢复测试（见 `student_agent/backend/tests/conftest.py:L40-80`）：
     **严禁使用 `55432/education` 开发业务库！** 必须将环境变量 `STUDENT_TEST_DATABASE_URL` 指向本机专用一次性回环 PostgreSQL 集群（要求 `host=127.0.0.1`、`user=student_p2_test`、`dbname=postgres`，例如 `postgresql://student_p2_test@127.0.0.1:51080/postgres`；若本机尚未启动该临时测试容器，可用 Docker 临时拉起一个仅绑定 `127.0.0.1` 随机端口、`POSTGRES_USER=student_p2_test`、`POSTGRES_HOST_AUTH_METHOD=trust` 的一次性 `postgres:16` 容器，跑完销毁）。`conftest.py` 会自动创建并销毁随机 `student_p2_test_*` 库。
4. **缝 2：平台后端 Cookie BFF 路由测试**：
   ```powershell
   .\platform\.venv\Scripts\python.exe -m pytest -q platform/backend/tests/unit/test_student_reset_routes.py
   # 以及新增的平台流式/abort 转发测试文件
   ```
5. **缝 3：学生端前端单测、构建与 Playwright E2E**：
   ```powershell
   Set-Location student_agent/frontend
   npm run test:unit
   npm run build
   npm run test:e2e
   ```
