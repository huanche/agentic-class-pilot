# 01: 搭建 `student_agent/pi_runtime` TypeScript 基础骨架、预算护栏与基础流式对话

**Context & Contracts:** 实施前必读 [`../spec.md`](../spec.md) 与 [`../contracts.md`](../contracts.md)（特别是 §1.1 依赖规范、§2 环境变量、§4 内部 IPC 协议）。

**What to build:** 在 `student_agent/pi_runtime/` 下使用 `npm` 初始化独立的 TypeScript 运行时服务包，基于 `@earendil-works/pi-ai`、`@earendil-works/pi-agent-core` 与 `@earendil-works/pi-schema` 实现单回合有状态、跨回合无状态的教学 Agent 内部 HTTP/SSE 服务。完成动态端口启动握手（`stdout` 首行 JSON）、内部 Token 鉴权、`GET /health`、`POST /v1/turns/stream`（支持 `start_discussion` 开场白与 `submit_answer` / `postclass_answer` 纯文字流式回复、模型护栏与默认关闭深度思考模式）以及预留给后续停止功能的 `POST /v1/turns/{commandId}/abort` 中断注册表。本工单仅构建并单测 `pi_runtime` 独立包，暂不修改任何 Python、平台或前端文件。

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

### 必读参考文件（Code Anchors）
- `student_agent/backend/teaching/continuous_dialogue.py`：首先执行前置基线核验，确认文件中包含 `record_evidence`、`assess_card_evidence`、`mark_card_assisted`、`move_focus`、`show_question_card` 完整 5 个工具（防止误在旧 3 工具分支施工）；读取其中的 `PROMPT`、`_history`、`_message_context`、`_point_context`、`_reply` 预算护栏（90s 总预算 / 35s 单次超时 / 最多 6 次调用 / `parallel_tool_calls: false` / 1–6000 字回复长度校验）及返回 `changes` 结构。
- `student_agent/backend/infrastructure/model.py`：对齐环境变量回退优先级（`STUDENT_AGENT_API_KEY` / `LLM_API_KEY` / `AGENT_LLM_API_KEY` 等）与 DeepSeek 默认禁用深度思考（`thinking: {"type": "disabled"}`）及 `max_tokens` 兼容细节。
- `student_agent/backend/infrastructure/structured_logging.py`：对齐单行 JSON 结构化日志字段（`ts`、`level`、`service`、`event`、`request_id`、`session_key`）。

### 目标新增/修改路径
- `student_agent/pi_runtime/package.json`、`student_agent/pi_runtime/package-lock.json`、`student_agent/pi_runtime/tsconfig.json`
- `student_agent/pi_runtime/src/`（HTTP/SSE 服务入口 `server.ts`、模型配置与护栏、上下文组装、回合执行器与 `AbortController` 注册表；构建产物输出至 `dist/`，并将 `dist/` 或 `node_modules/` 按仓库 `.gitignore` 规范处理）
- `student_agent/pi_runtime/tests/`（基于本地假 OpenAI 兼容流式 HTTP 服务的 `node --test` 单元测试）

### 验收清单
- [ ] 前置检查确认当前工作树 `student_agent/backend/teaching/continuous_dialogue.py` 为完整 5 工具基线
- [ ] 仅依赖 `@earendil-works/pi-ai`、`@earendil-works/pi-agent-core`、`@earendil-works/pi-schema`（`^1.8.0`），绝不引入或暴露宿主机 `bash`/`read`/`write`/`edit` 工具；跨请求不在内存中保留会话实例
- [ ] `node dist/server.js` 支持 `PI_RUNTIME_HOST=127.0.0.1`、`PI_RUNTIME_PORT=0`、`PI_RUNTIME_TOKEN`，监听后在 `stdout` 输出 `contracts.md` §4.1 规定的 `pi_runtime_ready` 握手行；缺失或错误 `X-Pi-Runtime-Token` 返回 `403`
- [ ] 默认显式关闭底层模型深度思考（`STUDENT_AGENT_ENABLE_THINKING` 设为 `1`/`true` 时才开启）；强制遵守 `parallel_tool_calls: false`、单轮最多 6 次模型调用、90s/35s 超时及 1–6000 字非空最终回复校验
- [ ] `POST /v1/turns/stream` 针对 `start_discussion` 与文字 `submit_answer` / `postclass_answer` 能实时流式输出 `text_delta` 帧，并在正常结束时输出包含更新后 `dialogue` 与新增 `assistant` 消息的 `turn_result` 帧；违背预算护栏或上游模型报错时输出 `turn_error` 帧
- [ ] `POST /v1/turns/{commandId}/abort` 路由已就位，能中断对应运行中的回合流并触发 `turn_aborted` 帧（未知或已结束 `commandId` 幂等返回 `200 {"ok": true, "aborted": false}`）

### 可执行验证命令
```powershell
Set-Location student_agent/pi_runtime
npm install
npm run build
npm test
```
