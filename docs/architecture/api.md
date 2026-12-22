# 本地接口与事件约定

浏览器走同源 /api。直接运行时也可以访问 [OpenAPI](http://127.0.0.1:3410/api/openapi.json) 和 [Swagger](http://127.0.0.1:3410/api/docs)。[本地 OpenAPI 快照](./openapi.json)与文档一同保存。路由由 Nest 自动生成，入参约束在 [共享契约](../../packages/contracts/index.ts) 及各控制器的 Zod 校验中。下表路径均省略 /api。

| 方法与路径 | 调用方 | 输入与结果 |
| --- | --- | --- |
| POST /auth/register、/auth/login、/auth/logout | 未登录或本人 | email、password，注册另有 role 和可选 invite。登录设置 HttpOnly 的 pilot_sid，有效期 12 小时 |
| GET /health、/me、/organization | 健康检查或本人 | 运行版本、当前身份、所属组织。健康接口只检查 API 和数据库，Redis 故障时仍可接单 |
| GET /models | 教师 | 默认模型和允许选择的提供商，不返回密钥 |
| GET、POST /courses | 成员或教师 | 查询本人课程，创建传 title，返回 id 和选课码 code |
| POST /courses/join | 学生 | code，重复选课无副作用 |
| GET /courses/{id}/workspace | 课程教师 | 材料与草稿列表 |
| POST /courses/{id}/materials | 课程教师 | multipart 的 file，单个文件上限 64 MiB。PPTX、PDF、DOCX、TXT 或 Markdown |
| POST /tasks | 课程教师 | 必传 Idempotency-Key 和下方请求体。返回 id、resourceId、status、executionVersion 等 |
| GET /tasks/{id}、/tasks/{id}/events | 本人或本组织管理者 | 任务状态或事件流 |
| POST /tasks/{id}/cancel、/tasks/{id}/retry | 本人或本组织管理者 | 空对象。只允许重试当前资源版本的失败或已取消任务 |
| GET /drafts/{id}、/drafts/{id}/audio | 课程教师 | 大纲、预览图、页面、关联任务，或配音索引和字幕 |
| POST /drafts/{id}/approve | 课程教师 | revision 和完整 lines，保留原页编号与顺序，逐行提供 page、title、level、quiz、goal |
| PATCH /drafts/{id}/pages/{pageId} | 课程教师 | revision 为页版本。传 texts 数组替换分段讲稿，或传 regenerate 为 true 重做该页 |
| POST /drafts/{id}/render | 课程教师 | 允许开始录制。未配音页面在音频通过验证后自动进入后续流程 |
| POST /drafts/{id}/publish | 课程教师 | revision 为草稿版本。preparing 表示准备中，需再次确认。published 才返回 publicationId |
| GET /courses/{id}/published-content | 课程成员 | 返回 published、courseId、draftId、publicationId、revision、pages，隐藏答案。无发布记录返回 unpublished。请求失败与无发布分开显示 |
| GET /files/{id} | 教师或获授权学生 | 学生只能访问当前快照引用的音视频，支持单区间 Range |
| GET /learning/{publicationId} | 学生 | 本人阶段、游标、秒数、已完成页、作答记录和 revision |
| POST /learning/{publicationId}/quiz | 学生 | page 从 1 开始，choice 从 0 开始。首答计分，提交后才返回解析 |
| POST /learning/{publicationId}/progress | 学生 | page、seconds、revision、可选 advance 与 response。须完成全部视频和指定题目，后续阶段要交学习记录 |
| GET、POST /agent/sessions | 本人 | 查询本人会话，创建传 courseId |
| GET、POST /agent/sessions/{id}/messages | 本人 | 发送需 Idempotency-Key、text 和 revision。教师可选传 operation，见下文 |
| GET /agent/sessions/{id}/events | 本人 | 按会话回放事件 |
| GET /admin/tasks、/admin/metrics、/admin/audit、/admin/receipts | 管理员 | 脱敏的任务、运行指标、审计与未确认调用 |
| POST /admin/receipts/{receipt}/confirm-not-run | 管理员 | 仅供应商确认未执行时传 confirmedNotExecuted 为 true 和核对凭据 evidence。审计留存摘要。解锁后需另行重试 |

## 创建讲解草稿

```json
{
  "courseId": "课程 UUID",
  "materialId": "上传得到的 UUID",
  "title": "一维数组",
  "mode": "高保真（测试）",
  "overview": "掌握数组定义，在数组越界后加一道判断题",
  "model": "default"
}
```

请求头 Idempotency-Key 使用随机 UUID。网络中断时对同一次提交沿用原键。需要独立对照草稿时使用新键。相同键与不同参数返回 409。批准审核时读取最新 draft.revision 和 outline，传入 revision 与 lines。操作页面时传页版本。禁止从队列任务状态推断课程已发布。

教师会话可以显式附加操作。申请录制时传 `{"kind":"render","draftId":"草稿 UUID","revision":1}`，申请大纲时传 `{"kind":"outline","input":上面的创建参数}`。授权对象只适用于本次消息，模型不能改变目标。工具未调用就不写入。学生请求携带操作返回 403。

## SSE 与错误

事件有全局递增 id，字段 event 使用 status、progress、tool、delta 或 message，data 是 JSON。浏览器断线通过 Last-Event-ID 恢复，也可 GET 时传 after。心跳间隔 12 秒。界面重开后先取草稿及任务当前快照，再订阅未完成任务。任务重试时按 executionVersion 过滤旧事件。

- 400 表示输入校验或页码、时长不合法。401 需要重新登录。403 表示身份或课程范围不符。
- 409 表示请求冲突、阶段未满足、旧版本、上一轮未结束或调用待核对。先读当前快照。
- 503 表示服务暂不可用，前端显示重试。不能显示“等待教师发布”。
- GET /classroom 是仅供原稿播放器调用的内部接口，需绑定草稿和有效期的签名。普通课堂会话不获得该凭据。
