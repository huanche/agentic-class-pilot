# 迁移边界与核对清单

[基线调查](./baseline.md) · [接口](../architecture/api.md) · [运行与回退](../deployment/README.md)

使用独立 pilot schema。旧 public、teacher、student 仍是历史资料来源，不修改旧表、不清空原库。启动只会执行编号 SQL，不自动导入旧数据。新进程依赖 TypeScript、PostgreSQL、Redis 和专业媒体工具，默认 Compose 不启动旧 FastAPI、Python 业务后端或 LangGraph。

## 功能与接口对照

| 原功能与代码路径 | 新入口 | 已验证范围与差异 |
| --- | --- | --- |
| platform 的账号、登录、选课 | /api/auth、/api/courses | 本机注册与课程权限，支持 Argon2 和 bcrypt。旧登录令牌需要重新登录，旧组织及账号策略须核对 |
| teacher_agent 的 course-space 资料 | /api/courses/{id}/workspace、materials | 单课程资料列表，支持带文字层 PPTX、PDF、DOCX 和文本。课程周次树、扫描件 OCR 与资料加工工具未完全迁移 |
| teacher_agent 的 course-space/jobs | /api/tasks、/api/drafts/{id}/approve | 四入口共用独立草稿和审核。学习要求、随堂题、页面与讲稿编辑、配音、单页重试已接入。暂不强制总时长 |
| OpenMAIC 动作与画布 | packages/courseware、packages/video | 生成结构化分段，按同一元素 ID 高亮、录制和对齐字幕。当前 AI 画布为标题与分块，缺少复杂布局、公式、图表和自由拖拽编辑的完整等价实现 |
| 原稿播放与课堂预览 | video-render、compose.native.yaml | 复用原稿兼容模块和放映桥。缩略图为可选的原生首帧，需 DocumentServer。原稿加载失败时显示错误，高保真不会自动转为网页近似画面 |
| 逐页配音和录制 | /api/drafts/{id}/audio、render、publish | 编辑生成新页版本，配音就绪后录制。按本轮要求恢复预览或发布时触发 MP4。首张可看后其余并发。发布准备完需老师再次确认 |
| teacher_bridge / student_bridge 读取 | /api/courses/{id}/published-content | 直接按课程和发布指针查询。请求错误、未发布和可访问内容分开，学生不读取教师草稿 |
| student_agent 学习 | /api/learning/{publicationId}、progress、quiz | 学习、复述、巩固、讨论、总结、课后和完成。已实现视频、原地测验、主观阶段记录。旧互动实验、多人课堂和智能教学评价未逐项移植 |
| 教师工具、学生会话 | /api/agent/sessions | 共用 Pi，教师和学生队列分离。工具仅覆盖课程、个人进度、讲解、已确认的大纲与录制，其他旧工具待迁移 |
| 管理与运维 | /api/admin、infra/monitoring | 脱敏任务、重试、取消、回执核查、指标和审计。仅本地验证，保留旧部署和旧 GitHub 工作流 |

## 数据对照

| 来源 | 新表 | 处理 |
| --- | --- | --- |
| public.user | account、legacy_ref | 保留 UUID、哈希、激活状态，规范邮箱，超级用户映射 admin。默认映射到本地教学空间。无法识别的角色停用，碰撞时报错 |
| public.course | course、legacy_ref | 核对所有者并保留课程 UUID、标题、选课码，缺码的补随机码 |
| public.enrollment | member | 按双主键插入，核对漏项 |
| teacher.mentra_course_material_files | asset、material、legacy_ref | 按关联课程与摘要建立只读引用，校验大小与 SHA-256。原表仍需保留，文件改变会报错 |
| teacher.mentra_classrooms | legacy_ref | 只关联能映射的课件，尚未转换全部历史画布、音视频和发布快照 |
| student.student_sessions | legacy_ref | 只关联课程成员会话，原历史分数、对话和进度尚未转写到新版 |
| 新增 | draft、page、page_history、source_preview、publication、learning、score | 审核、增量修改、版本固定、独立成绩和进度 |
| 新增 | task、outbox、event、worker_health、model_call、provider_check、teacher_grant、audit | 分发、恢复、用量、授权和核对记录 |

## 数据演练顺序

1. 在隔离的本地数据库副本记录旧表计数、角色映射、对象文件和课程关系。不要指向生产。对来源无关的账号、课程、所有权冲突停止导入。
2. `node --import tsx infra/migrations/run.ts` 在事务内持有迁移锁，按顺序执行并验证历史脚本摘要。已应用的 SQL 不允许原地修改。
3. `node --import tsx infra/migrations/import.ts` 默认显示映射数量然后回滚，使用同一份只读来源再次核对。仅在专用本机副本确认后使用 `--apply-local`。旧材料映射只为兼容读取，需额外迁移才能移除旧源表。
4. 人工核对旧课程、发布、学习记录、音频视频和文件存取，逐个确认无法关联的账号与材料。当前没有从用户或生产库抽取数据执行此步骤。
5. SQL 回退脚本仅用于停止新版后的本地副本，把 schema 重命名为 pilot_suspended。不能同时保留同名备份，不能在新用户仍写入时运行。新业务行需另行核对后合并，禁止以重新初始化替代回退。
