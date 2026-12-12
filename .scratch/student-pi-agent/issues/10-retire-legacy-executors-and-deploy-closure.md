# 10: 旧版 Python 对话执行器清理、存量会话兼容验收与启动部署回滚收口

**Context & Contracts:** 实施前必读 [`../spec.md`](../spec.md) 与 [`../contracts.md`](../contracts.md)（特别是 `spec.md` Implementation Decisions §2 存量兼容策略、§7 部署集成及 `contracts.md` §6 全套验证命令）。

**What to build:** 在 `pi-agent` 流式教学与中断恢复全链路跑通后执行架构收口：将新会话初始对话状态构造提取至纯状态模块，彻底删除 Python `backend/teaching/` 下已退役的旧版对话智能体执行器文件（保留课前知识点提取 `content/knowledge.py` 与学习证据所需的纯状态模块），清理退役的动态命令入口并更新模块依赖纯度测试；全面验证三类存量会话兼容（现行连续对话无缝续聊、已完成旧会话照常看反馈与回看、极早期半途旧会话清晰提示一键重置）及平台 7 个内部学情接口；最后把 Node 环境检查、`student_agent/pi_runtime` 构建产物检查与部署失败回滚完整接入本地全栈启动器（`scripts/local_dev.py`）和线上部署脚本（`student_agent/scripts/server-deploy-student.sh`）。

**Blocked by:** 09: 前端“停止生成”交互、防 409 版本同步回填重发与断网自动恢复

**Status:** ready-for-human

### 必读参考文件（Code Anchors）
- `student_agent/backend/teaching/service.py`：查看 `new_dialogue`、`opening_text`、`describe_session`、`finish` 及仍从 `graph.py` 导入的 `initial_state`（删除 `graph.py` 前须先将 `initial_state` 下沉到纯状态模块如 `typed_state.py` 或 `progression.py`）；为极早期非连续对话且未完结（`phase != "done"`）的历史会话统一返回清晰的 `409` 升级引导文案（提示点击重置本课重新开始）。
- `student_agent/backend/evidence/records.py`（`L16-21`）：确认其依赖的纯状态模块 `teaching/progression.py` 与 `teaching/postclass_state.py` **必须保留**。
- `student_agent/backend/content/knowledge.py` 与 `student_agent/backend/infrastructure/published_knowledge.py`：**保持原样不改动**（首期继续承担课前知识点提取）。
- `student_agent/backend/tests/test_module_layout.py`：查看 `pure` 纯模块白名单（`L45-60`）、无环导入与冷启动检查（`L82-112`），同步移除已删模块并确保架构约束测试全绿。
- `student_agent/backend/internal_platform.py` 与 `contracts/student-service-api.yaml`：核对 7 个面向平台的内部接口在 `pi-agent` 新会话下的数据一致性。
- `scripts/local_dev.py`（`L199-246` `check_dependencies` 与构建逻辑）及 `student_agent/scripts/server-deploy-student.sh`（`L39-75` 部署与 `rollback()` 函数）：补齐 `student_agent/pi_runtime` 的依赖/构建产物校验与回滚恢复。

### 目标新增/修改路径
- 删除退役执行器：`student_agent/backend/teaching/continuous_dialogue.py`、`typed_teaching.py`、`graph.py`、`postclass.py`、`dynamic_teaching.py`、`dynamic_state.py`（以及仅测这些已退役旧执行器的专属过时测试文件，同步迁移通用业务回归用例至新流式测试套件）
- 更新：`student_agent/backend/teaching/service.py`、`typed_state.py`（或 `progression.py` 承载 `initial_state`）、`student_agent/backend/main.py`、`student_agent/backend/tests/test_module_layout.py`
- 更新启动与部署脚本：`scripts/local_dev.py`、`student_agent/scripts/server-deploy-student.sh`、必要时更新 `student_agent/README.md` 与 `student_agent/docs/architecture/student-directory-layout.md`

### 验收清单
- [ ] 退役的 6 个旧对话智能体执行器文件已从 `student_agent/backend/teaching/` 彻底移除；课前知识点提取（`content/knowledge.py`）与 `evidence/records.py` 依赖的纯状态模块完整保留且全部测试全绿
- [x] `test_module_layout.py`（无旧路径残留、纯状态模块零 I/O 依赖闭包、无环导入、三个入口引用同一 `app`、无 `lifespan` 冷启动 `/api/session/health` 200）100% 通过
- [ ] 三类存量会话兼容测试通过：① 现行 `continuous_dialogue` 存量快照直接由 `pi_runtime` 无缝流式续聊；② 已完成（`phase == "done"`）的任何历史旧会话正常查看反馈、聊天记录与视频回看；③ 极早期非连续对话格式的未完结半途旧会话返回清晰的升级重置提示，且执行 `reset_lesson` 后可正常开启新版课堂
- [ ] `internal_platform.py` 的名册掌握度、学情统计、聊天会话与消息分页接口在新会话数据上验证通过
- [ ] `powershell -NoProfile -ExecutionPolicy Bypass -File .\start-local.ps1 -CheckOnly`（当本地具备 `platform/.env` 时）能校验 `pi_runtime` 构建产物就绪；`server-deploy-student.sh` 具备 Node 校验、`pi_runtime` 构建/产物备份及失败时在 `rollback()` 中同步回滚 `pi_runtime` 的能力（可通过 `bash -n` 语法检查）
- [ ] 全仓相关测试套件（`pi_runtime` TS 单测、学生端 Python 全量后端测试、平台 BFF 路由单测、学生端前端单测 + `npm run build` + Playwright E2E）全部绿灯通过

### 可执行验证命令
```powershell
Set-Location student_agent/pi_runtime; npm run build; npm test; Set-Location ../..
python -m pytest -q student_agent/backend/tests
.\platform\.venv\Scripts\python.exe -m pytest -q platform/backend/tests/unit/test_student_reset_routes.py platform/backend/tests/unit/test_student_streaming_routes.py
Set-Location student_agent/frontend; npm run test:unit; npm run build; npm run test:e2e; Set-Location ../..
```


## Comments

### 2026-12-12 实现与验证记录

- 迁移了新会话初始状态构造，移除了 6 个旧 Python 执行器和退役命令。保留知识点提取、内容绑定和学习证据所用的纯状态模块。SSE 与超时后重新领到的命令共用 Pi Runtime。
- 连续会话按原快照继续。已结束的旧会话可以看反馈和视频，未完成的旧会话显示升级说明与确认重置入口。旧快照在流式命令入账事务中校验。
- 本地启动检查 Node 版本与运行时构建产物。部署在临时目录构建运行时和解包前端，切换失败时恢复各自产物及配套的 Node 依赖。
- 学习端离线 `python -m pytest -q backend/tests` 得到 195 通过、111 跳过。定向回环 PostgreSQL 测试对学情、聊天接口、跨进程历史快照、知识内容与 Cookie 命令做了验证，结果为 35 通过、1 跳过。流式回归以脚本替代模型推理，覆盖重入、持久化、恢复和内部凭据边界。
- 平台 BFF 离线单测使用 `pytest --noconftest` 跑 `test_student_reset_routes.py` 和 `test_student_streaming_routes.py`，18 项通过。Pi Runtime 的 `npm run build` 与 `npm test` 通过，13 项测试通过。学生前端生产构建通过，53 项单测和无头 Edge 的 32 项 Playwright 测试通过。启动脚本 14 项离线单测通过，部署脚本 `bash -n` 通过。
- 全量 PostgreSQL 回归、部署环境真实模型、平台七个内部接口在新会话上的统一联验和实际部署回滚仍待验收。当前工作树缺平台 Python 环境和本地配置，完整的 `start-local.ps1 -CheckOnly` 未通过环境前置检查。
