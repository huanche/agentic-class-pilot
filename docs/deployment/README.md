# 运行本地试验栈与回退

范围限定在本机。新代码在独立分支 codex/nest-outbox-local，应用代码版本 a167d0f。旧工作树、生产数据库、云主机、TCR 和远端分支均未切换。当前机器有两套隔离数据，账号不互通。

| 入口 | 运行方式 | 数据边界 |
| --- | --- | --- |
| [容器版](http://127.0.0.1:3412) | WSL 的 PilotNestLocal 发行版，Compose | PostgreSQL 16、Redis 7.4、files 专用卷，中文语音用 espeak-ng |
| [Windows 版](http://127.0.0.1:3410) | Next、Nest、Relay 和五个 Worker 分开运行 | 另一个本机数据库及 Redis，中文语音写入 WAV，不外放 |

可以注册本地教师账号，新建课程，上传带文字层的资料或用三行短文和单独一行的 --- 分隔成几页。选择 AI 课件并填写概述，生成大纲，勾选随堂题，确认后全屏预览。全部通过验证后发布，再用另一个浏览器会话注册学生并输入选课码。模拟模型只用于验证链路。不要拿模拟内容授课。

## 新环境启动

使用 Docker Compose v2 或更新版本和 Linux 容器。根目录复制 .env.example 为 .env，离线生成彼此不同的 POSTGRES_PASSWORD、REDIS_PASSWORD。推荐使用 32 字节随机数的十六进制表示。使用默认本地模型时，外部模型、语音和 S3 配置均留空。不要以测试配置对外开放端口。保持 .env 仅本机可读。

```sh
docker compose config -q
docker compose build web migrate
docker compose up -d --no-build --wait --wait-timeout 240
docker compose ps -a
docker compose exec -T api node --import tsx infra/migrations/run.ts
docker compose up -d --no-build --scale video-worker=2
docker compose restart generation-worker
```

默认只将 web 暴露在 127.0.0.1 的 3410 端口。调整 WEB_PORT 时同时设置匹配的 WEB_ORIGIN。迁移服务退出码 0 后其他服务启动。Redis 只在内部网络，启用认证、AOF、everysec、noeviction 和 512 MiB 上限。内存利用率达到 80% 后管理指标产生提示。使用 dev、test、production 前缀，不同环境还应分离数据库与卷。

本机使用 Windows PowerShell 在独立工作树目录运行以下命令复查容器。

```powershell
wsl.exe -d PilotNestLocal -- sh -c 'export WEB_PORT=3412 WEB_ORIGIN=http://127.0.0.1:3412 PILOT_DEPS=pilot-base:local; docker compose ps -a'
Invoke-RestMethod http://127.0.0.1:3412/api/health
```

如果本机重启后 Docker 守护进程没有运行，先在 PowerShell 中执行以下命令。只管理这次新建的 PilotNestLocal 发行版和 pilot-local 项目。已构建镜像采用 .env 里固定的应用版本。Windows 直跑环境不是容器启动的依赖。

```powershell
Set-Location -LiteralPath 'E:\codexDIR\agentclass\pilot-nest-local'
wsl.exe -d PilotNestLocal -- docker info --format '{{.ServerVersion}}'
if ($LASTEXITCODE -ne 0) {
  Start-Process -FilePath wsl.exe -WindowStyle Hidden -ArgumentList '-d PilotNestLocal -- dockerd --log-level=warn'
  Start-Sleep -Seconds 8
}
wsl.exe -d PilotNestLocal -- sh -c 'export WEB_PORT=3412 WEB_ORIGIN=http://127.0.0.1:3412 PILOT_DEPS=pilot-base:local; docker compose up -d --no-build --pull never --scale video-worker=2 --wait --wait-timeout 240'
```

暂时停用容器版可在同一目录执行 `wsl.exe -d PilotNestLocal -- docker compose stop`，数据卷保留。请勿删除发行版或数据卷。

本次直接拉取较大的 npm 包出现超时。使用相同 Node 24 基础镜像、相同 pnpm 版本和未修改的冻结锁文件构建 pilot-base:local。在本地构建进程内对五个大包使用经过 SHA-512 核验的 npm 缓存，其他包仍从官方源下载。PILOT_DEPS 仅用于复用这个本地依赖层，普通环境保持默认 base。依赖变更后必须重新构建该层或取消覆盖。未验证本机低速网络上完全无缓存的第二次构建。媒体层按 APT 签名索引校验下载内容，无法预取的包交回 APT 安装。

## 专业服务和模型

- 高保真需在 .env 另设 NATIVE_SECRET 和 DOCUMENT_JWT，两份不同的至少 32 字符随机密钥。使用经过自己环境验证的 DOCUMENTSERVER_IMAGE 标识。执行 `docker compose -f compose.yaml -f compose.native.yaml config -q` 后，用同一组合启动。文档服务、渲染桥和网关只在容器内访问。使用现有外部渲染服务时，应保证与 API 的内部签名及原稿卷匹配。尚未执行真实 DocumentServer 放映验收。
- MODEL_PROVIDER 可设 deepseek、qwen、compatible。配置对应 API_KEY、MODEL，兼容服务还需 BASE_URL。容器端 AVAILABLE_MODELS 使用逗号分隔的已配置名称。TEACHER_PROVIDER 和 STUDENT_PROVIDER 控制对话选择。PROVIDER_RPM 与 USER_TOKENS 需按服务商配额调整。COST_PER_MILLION 为手动配置的折算单价，默认 0 代表未配置。调用回执不确定时先通过供应商核对，不允许盲目重试。
- TTS_URL 要求服务返回 WAV。TTS_KEY、TTS_MODEL、TTS_VOICE 按实际接口配置。EMBEDDING 系列变量用于可选适配器，未默认启用向量检索。
- 文件默认写入挂载卷。选择 S3 时设置 S3_BUCKET、S3_ENDPOINT、AWS_REGION 与最小权限凭据。各读写进程必须使用同一后端。更换后端前迁移并逐项核验已有对象，不能只改地址。
- 管理员仅由本地运维使用 infra/monitoring/bootstrap.ts 创建。为该命令临时注入 PILOT_ADMIN_EMAIL、PILOT_ADMIN_PASSWORD，密码至少 16 位，避免把密码写到历史命令。不要直接使用测试账号或从日志复制认证令牌。
- `node --import tsx infra/monitoring/cleanup.ts` 只报告 7 天以上未入索引的本地文件。离线模式需手工停止全部写入方并明确指定 --offline-apply。保留所有有数据库索引的文件，包括历史快照和配音。没有自动回收 S3 中的对象。

## 验证和扩容

默认教师 3、学生 20、课件 2、语音 4、每个录像 Worker 2。录像队列全局上限 2，由 Relay 在投递前调用 setGlobalConcurrency 设置。其他并发配置按实例生效。增加实例时应重新核对数据库连接数、供应商配额和机器 CPU。不要将本机压测外推为云端 4 核 16 GB 的承载上限。

CI 文件 .github/workflows/nest-local.yml 只构建和执行预检，没有上线步骤。原有工作流未修改。本机直接开发使用 Node 24、pnpm 11.25.0，另配 DATABASE_URL、REDIS_URL、CHROME_PATH、FFmpeg、ffprobe 和中文语音引擎。在仓库根目录执行 pnpm install --frozen-lockfile、pnpm migrate、pnpm check 和 pnpm build。每个服务由独立的 `node --import tsx apps/<服务名>/main.ts` 启动，Web 用 Next 启动。测试命令见[实测报告](../testing/README.md)。

## 上线前与回滚

1. 本次不执行任何生产切换。未来须在脱敏副本验证历史发布版本、成绩、原稿动画、旧课兼容和读写权限。真实模型限额、文件恢复演练与持续负载通过后再审批。
2. 记录待替换版本的镜像摘要、代码版本、环境配置、数据库和对象存储一致性备份，检查恢复可用性。先在独立网络与独立队列前缀部署整套候选版本，跑通教师发布及学生学习。
3. 切换前停止旧系统新写入，等待旧任务结束，补齐变更并复核身份、发布、进度和资产数量。保留旧栈只读。监控 Outbox 积压、失败率、首屏与发布内容访问。
4. 异常时停止新版接收新写入和继续投递，安全排空或取消在途任务，保存新增记录并对账。确认旧系统能读回这些变化后再恢复旧入口，保留新版数据库与文件用于前向修复。禁止删除数据卷。跨版本新写入没有自动反向同步，未经演练不能直接回切。
