# 师生工作台与平台服务切换

2026-12-26。适用于已有 Pilot 768fbd0 和教师镜像 7927a80c2863 的腾讯云主机。新版服务使用同一站点和原有登录会话。部署记录以发布目录的 REVISION、源码包校验和、镜像摘要和公网健康接口为准。

## 运行边界

| 操作 | 调用与数据 |
| --- | --- |
| 账号、验证码、密码、个人模型、选课 | Next.js → Nest platform，继续使用原 PostgreSQL public 表。管理端用户状态变更有 CSRF 与角色校验。旧个人凭据保持原值，新写入使用版本化密文。新版对话与默认生成模型需在个人模型页显式启用，语音仍用平台配置 |
| 原课程资料、周次树、画布编辑、原稿放映 | 保留原 Next 教师工作区及原数据卷。内嵌预览经 Nest 过滤主页入口，普通全屏窗口保留导航。原工作区的文字助手经 stdin 适配进入教师 Pi 队列，截图仍由原视觉模型处理，原工作区直接生成与编辑的旧 API 仍由该 Next 服务处理 |
| 原课件学习 | Nest platform 只取教师端已发布快照与已选课学生的历史记录。继续用原播放器处理原生画面、互动和测验。学情报表显示历史汇总与新进度，旧记录不覆盖。旧资料及讨论回读，原课时知识基于已发布画面及讲稿摘要，未复刻旧自动评价算法 |
| 新版四种课件入口 | Next.js → Nest API → PostgreSQL 任务与 Outbox → Redis/BullMQ → 各 Worker → PostgreSQL → SSE。配音、视频各自重试，首张优先，其余全局上限 2。教师可提前预览，验证完成并确认发布后学生可见 |
| 助手 | 教师与学生各用独立 Pi Worker。历史课堂按账号、课程、发布快照校验，原编辑器 session 与常规对话分开。旧有操作计划继续使用原工作区的确认步骤 |

## 迁移与演练

1. 校验当前服务版本、证书、磁盘、待处理任务和在线课堂。对原业务库及 pilot 库执行 pg_dump -Fc，分别检查 pg_restore -l 和 SHA-256。应用 006_history.sql 和 007_editor.sql 前核实 001–005 摘要，禁止重写已应用迁移。
2. 从匹配的 Git 提交生成发布目录，写入完整 REVISION。保持数据库和 Redis 在同一 Compose 项目，禁止删除卷。在主机上运行 `python3 infra/cloud/platform-config.py` 创建仅 root 可读的环境文件。Python 只用于部署配置和校验。
3. 运行 `bash infra/cloud/stack.sh build migrate web`，然后 `bash infra/cloud/verify-pilot.sh`。它用无外网临时 PostgreSQL、Redis、Next.js、Nest 和模拟模型做隔离验证，浏览器静音。`bash infra/cloud/editor.sh --prepare` 校验旧容器原始配置，创建保留原挂载的候选容器。`bash infra/cloud/activate-v2.sh --check` 验证 Caddy 配置。
4. 空闲窗口运行 `bash infra/cloud/stack.sh run --rm --no-deps migrate` 两次核对幂等，先启动 platform，再只更新 web、api、relay、五类 Worker 与原生播放服务，不能重建 postgres 和 redis。运行 `bash infra/cloud/editor.sh --switch` 和 `bash infra/cloud/activate-v2.sh --switch`。后者接管教师端认证转发和网关，探测成功后再停止两项旧 FastAPI，重复检查并更新 current。查看域名 /pilot/api/health 和 /api/v1/utils/health-check 中的一致版本号。
5. 原有宿主机恢复脚本仍留存。切换成功后 nest-active 标记阻止旧服务随机器启动。新版本需要独立的部署流程，旧 main 工作流仅适用于原教师镜像。

## 回滚

在对应新版本目录执行 `bash infra/cloud/activate-v2.sh --restore`，恢复系统服务、转发和 Caddy。再运行 `bash infra/cloud/editor.sh --restore`。如果网关探测已自动回滚，跳过第一条。到恢复后的 /srv/pilot-cloud/current 执行 `bash infra/cloud/stack.sh up -d --no-deps api web relay teacher-worker student-worker generation-worker tts-worker video-worker native-player native-gateway`，保留新表、文件和队列。升级期间新增的进度及对话仍保存在 pilot，旧程序看不到这些数据。新写入的个人配置若要回退到旧平台，需要先保留密文备份，再由账号所有者重新设置。回退只换程序，不还原旧数据库覆盖新增数据。

## 未覆盖的验收

合成师生、模拟模型和静音浏览器测试不能替代每个真实课程、真实邮件投递、课堂高峰压测或长期运行验证。旧多人协作、会话评价、部分管理功能与旧接口仍需逐项对照。旧编辑器有独立的文档处理、课件任务和视觉输入分支，不能据此认为仓库中的所有旧实现均已删除。历史学习阶段取有相同课程和版本的活动记录；新阶段提交记录文字，尚无同等的旧知识评分算法。并发及恢复数据见 [本地测试记录](../testing/README.md)。
