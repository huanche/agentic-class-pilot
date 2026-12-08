# 08: 后端与平台层主动“停止生成（`/abort`）”原子回滚、落库并发幂等与断流继续落库

**Context & Contracts:** 实施前必读 [`../spec.md`](../spec.md) 与 [`../contracts.md`](../contracts.md)（特别是 §3.2 显式停止端点、§4.2 `POST /v1/turns/{commandId}/abort`、以及 `spec.md` Implementation Decisions §4 停止与断网语义）。

**What to build:** 在学生端 Python 后端与 `platform` Cookie BFF 上线 `POST /api/session/{sid}/commands/{command_id}/abort`，实现严格的整轮原子回滚、落库同毫秒撞车幂等保护以及与客户端意外断流的严格区分。当收到显式 `/abort` 时，按全局行锁顺序（`session FOR UPDATE` → `command FOR UPDATE`）检查状态：若仍处 `pending`/`processing`，则置为 `cancelled`、清空 `claim_token`、通知 `pi_runtime` 终止该回合推理、整轮不落库任何消息或工具状态变更，并返回携带当前数据库 `stateVersion`（接单后的 `V + 1`）的权威 `sessionView`；若恰好已是 `completed`，幂等返回 `status: "completed"` 与最新 `sessionView`；若浏览器仅意外断开 SSE HTTP 连接而未调用 `/abort`，后台继续跑完推理并正常 CAS 落库。本工单专注后端与平台 BFF 实现及并发/恢复测试。

**Blocked by:** 02: Python 子进程动态端口自愈托管与学生端流式命令原子接单落库

**Status:** ready-for-agent

### 必读参考文件（Code Anchors）
- `student_agent/backend/infrastructure/commands.py`：重点阅读顶部锁序声明（`Row locks order session before command everywhere`）、`accept`（`L70-71` 对 `cancelled` 抛 `COMMAND_CANCELLED`，`L103-108` 接单时已将 `student_sessions.state_version` 升至 `V + 1`）以及 `complete`（`L159-176` 校验 `status == "processing"` 与 `claim_token`）。在此新增遵循同一锁序的幂等 `cancel(sid, command_id)`。
- `student_agent/backend/session/command_runtime.py` 与 `student_agent/backend/main.py`：实现后台异步驱动 `pi_runtime` 回合与前端 SSE 订阅分离（或屏蔽客户端单纯断流引发的 `CancelledError` 误取消），使普通 HTTP 断流不中断回合落库，而显式 `abort` 立即取消并向仍在监听的 SSE 流发送 `event: aborted`。
- `platform/backend/app/api/routes/student_learning.py`：在 `L133-137`（`/{sid}/commands/{command_id}/status` 旁）新增 `POST /{sid}/commands/{command_id}/abort` 转发路由。

### 目标新增/修改路径
- `student_agent/backend/infrastructure/commands.py`（新增锁序安全的幂等 `cancel`）
- `student_agent/backend/session/command_runtime.py`、`student_agent/backend/main.py`
- `platform/backend/app/api/routes/student_learning.py`
- `student_agent/backend/tests/test_pi_abort_and_recovery.py`（新增缝 1 停止回滚、版本 `V + 1` 连续提交无 409、`complete` vs `cancel` 撞车幂等、客户端断流后台继续落库测试）
- `platform/backend/tests/unit/test_student_streaming_routes.py`（补充 `/abort` BFF 鉴权与转发单测）

### 验收清单
- [ ] `POST /api/session/{sid}/commands/{command_id}/abort` 在平台 BFF 与学生端均受完整身份与课程作用域保护
- [ ] 进行中调用 `/abort`：命令状态变为 `cancelled`、`claim_token` 清空、`pi_runtime` 收到终止指令，本轮学生消息、工具变更与半截回复**零落库**；返回 `{ commandId, status: "cancelled", appliedStateVersion: null, sessionView }`，其中 `sessionView.stateVersion` 为接单后的 `V + 1`；紧接着用新 `commandId` 和 `expectedStateVersion = V + 1` 提交新命令 `100%` 成功不报 `409`
- [ ] 同毫秒撞车幂等验证：当命令已由 `complete` 提交为 `completed` 后再调用 `/abort`（或重复调用 `/abort`），不报错、不把 `completed` 改回 `cancelled`，幂等返回 `status: "completed"`、`appliedStateVersion: V + 2` 与最新 `sessionView`；反之若 `cancel` 先拿锁完成，稍后到达的 `complete` 被令牌检查干净拒绝
- [ ] 意外断流不回滚验证：模拟客户端读取一半 `text_delta` 后直接断开 HTTP 连接（不调 `/abort`），服务端保持租约心跳继续完成推理并写入 `completed`；随后调用 `POST /api/session/{sid}/commands/{command_id}/status` 或 `GET /api/session/{sid}` 能读到完整新回复

### 可执行验证命令
```powershell
Set-Location student_agent/pi_runtime; npm run build; Set-Location ../..
.\platform\.venv\Scripts\python.exe -m pytest -q platform/backend/tests/unit/test_student_streaming_routes.py
python -m pytest -q student_agent/backend/tests/test_pi_abort_and_recovery.py
```
