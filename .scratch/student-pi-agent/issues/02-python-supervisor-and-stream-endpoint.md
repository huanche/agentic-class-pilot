# 02: Python 子进程动态端口自愈托管与学生端流式命令原子接单落库

**Context & Contracts:** 实施前必读 [`../spec.md`](../spec.md) 与 [`../contracts.md`](../contracts.md)（特别是 §2 环境变量、§3.1 对外流式命令契约、§4 内部 IPC 协议、§6 缝 1 验证说明）。

**What to build:** 在 `student_agent/backend` 中新增 `pi_runtime` 子进程自愈托管器，并在不破坏现有同步 `/api/session/{sid}/commands` 接口的前提下上线 `POST /api/session/{sid}/commands/stream`。FastAPI `lifespan` 启动时自动拉起 `pi_runtime`（绑定 `127.0.0.1:0` 动态端口，意外退出或被强杀时按指数退避上限自动重启；支持 `STUDENT_PI_RUNTIME_URL` 开发态外部热重载覆盖）。流式端点在返回 `200 text/event-stream` 前同步完成鉴权校验与单事务原子 `accept + claim`（防后台 2 秒恢复线程抢锁），随后连接 `pi_runtime` 实时转发 `accepted`、`text_delta` 事件，回合正常结束时经 `commands.complete` 执行 PostgreSQL CAS 原子落库并推送 `completed` 事件，流中出错时执行 `commands.fail` 并推送携带接单后 `stateVersion`（`V + 1`）的 `error` 事件。

**Blocked by:** 01: 搭建 `student_agent/pi_runtime` TypeScript 基础骨架、预算护栏与基础流式对话

**Status:** ready-for-agent

### 必读参考文件（Code Anchors）
- `student_agent/backend/main.py`：重点查看 `lifespan`（`L27-36`）、`platform_session_boundary`（`L42-75`，注意 `@app.middleware("http")` 会在流生成器运行前清空 `current_identity` 且 `L67` 硬写 `Cache-Control: no-store` 会覆盖 `no-transform`，必须改造为纯 ASGI 或对 `text/event-stream` 显式保护响应头）、`/api/session/health` 与 `/api/session/ready`（`L160-178`）。
- `student_agent/backend/infrastructure/commands.py`：查看 `accept`、`claim`、`renew`、`complete`、`fail`、`next_pending` 及行锁顺序（`session FOR UPDATE` 在前，`command FOR UPDATE` 在后），在此补充单事务原子 `accept_and_claim`。
- `student_agent/backend/session/command_runtime.py`：查看 `authorize`、`validate`、`_worker`（2 秒轮询恢复线程）、租约心跳续期与 `result` 快照视图构造。
- `student_agent/backend/infrastructure/release_check.py` 与 `student_agent/backend/tests/test_module_layout.py`：注意 `test_module_layout.py:L99-100` 在**不进入 `lifespan`** 的情况下调用 `TestClient(app).get('/api/session/health')`，必须保证冷导入返回 `200`，而在 `lifespan` 激活态与 `/ready` 检查子进程健康度。
- `student_agent/backend/tests/conftest.py`、`student_agent/backend/tests/test_reliable_commands.py`：参考隔离 PostgreSQL fixture `pg` 的用法。

### 目标新增/修改路径
- `student_agent/backend/infrastructure/pi_runtime_client.py`（或同层模块：子进程托管、动态端口读取、退避自愈重启、异步流式 HTTP 客户端；确保遵循 `test_module_layout.py` 模块依赖方向规则）
- `student_agent/backend/infrastructure/commands.py`（新增单事务原子 `accept_and_claim`）
- `student_agent/backend/session/command_runtime.py`、`student_agent/backend/main.py`、`student_agent/backend/infrastructure/release_check.py`
- `student_agent/backend/tests/test_pi_streaming_commands.py`（新增缝 1 端到端流式、双层错误、防抢锁与子进程崩溃自愈测试）

### 验收清单
- [ ] `lifespan` 自动拉起 `student_agent/pi_runtime`（`127.0.0.1:0`），退出自动清理；强杀 Node 子进程后托管器能按退避自动重启并刷新端口，重启窗口内请求返回可重试的 `503 MODEL_UNAVAILABLE`
- [ ] 未进入 `lifespan` 时 `GET /api/session/health` 保持返回 `200`（`test_module_layout.py` 100% 通过）；`lifespan` 激活态异常或未就绪时健康/就绪探针如实反映
- [ ] `platform_session_boundary` 不缓冲 SSE 流，且 `POST /api/session/{sid}/commands/stream` 响应头准确输出 `Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-store, no-cache, no-transform`、`X-Accel-Buffering: no`
- [ ] 推流前单事务原子 `accept_and_claim`，后台 `_worker` 绝不会抢领正在推流的命令；流运行期间保持租约心跳续期
- [ ] 双层错误协议验证通过：推流前 401/403/409/422/503 直接返回标准 HTTP JSON 错误；推流建立后遇 `turn_error` 调用 `commands.fail` 并输出携带 `stateVersion: V + 1` 的 SSE `event: error`
- [ ] 回合正常完成时调用 `commands.complete` 原子写入 `student_sessions` / `student_messages` / `learning_events` 并输出 `event: completed`（含最新 `sessionView`）；既有离线与 PostgreSQL 测试套件保持通过

### 可执行验证命令
```powershell
Set-Location student_agent/pi_runtime; npm run build; Set-Location ../..
python -m pytest -q student_agent/backend/tests/test_module_layout.py
# 配置一次性回环测试库 STUDENT_TEST_DATABASE_URL（user=student_p2_test, dbname=postgres，严禁用 55432 开发库）后运行：
python -m pytest -q student_agent/backend/tests/test_pi_streaming_commands.py student_agent/backend/tests/test_reliable_commands.py
```
