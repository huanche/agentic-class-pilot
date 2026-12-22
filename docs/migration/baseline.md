# 本地迁移基线

本地重构从远程 main bfc60326e17ed581b3606699b43f16d156058112 建立独立工作树，带入 direct-classroom 的十处未提交预览修复。原工作树 93d9128 落后 223 个提交，保留原状。线上教师健康接口返回 ok，不提供镜像摘要，本次不连接生产数据库，不推送。

| 原入口 | 原实现 | 迁移后入口 | 回归依据 |
| --- | --- | --- | --- |
| 平台登录、课程、选课 | platform/backend/app/models.py、FastAPI、Vite | Nest auth / courses / join | 角色和归属 |
| PPT 与编辑 | teacher_agent/lib/server/openmaic-courseware-steps.ts、course-space/jobs | materials / tasks / drafts | 原稿页序、动画、讲者备注、大纲审核 |
| 配音和录制 | teacher_agent/lib/server/classroom-video.ts、services/onlyoffice | tts / video-render | 首张可看、双路、字幕 |
| 学生读取 | platform/backend/app/api/routes/teacher_bridge.py、student_bridge.py | courses/{id}/published-content | 空结果和接口错误分开 |
| 对话和学习 | teacher-workspace-agent、student_agent/backend/session | agent/sessions / learning | 课程隔离、版本、续接 |
| 运维 | scripts、contracts、.github/workflows 下独立发布 | 本地 compose、独立 CI | 不触发旧部署 |

原版在 direct-classroom 运行了 pptx-animation、openmaic-courseware-steps、load-classroom、classroom-video 四组 Vitest，85 项通过。旧 contracts 记录跨服务接口子集，不等于所有业务路由。旧目录保留供回归与迁移核对，不纳入新运行时。
