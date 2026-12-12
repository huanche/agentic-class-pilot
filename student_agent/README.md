# 学生端

现行说明按 2026-11-22 工作区源码（`e9929e5`）核对。部署状态请查对应的发布记录。

学生从平台登录、加入课程并选择课时，观看课件播放器后进入知识点教学，结束后查看反馈、回看和继续课后学习。

- [文档总目录](docs/README.md)：按用途查找当前说明、历史方案、实施记录和验证证据。
- [学习流程](docs/guides/student-workflow.md)与[教学阶段](docs/guides/teaching-stages.md)。
- [当前架构](docs/architecture/student-architecture-current.md)与[源码目录](docs/architecture/student-directory-layout.md)。
- [知识点提取](docs/knowledge-extraction/README.md)与[教学实现索引](docs/knowledge-teaching/README.md)。
- [本地启动与验证](docs/guides/local-development.md)。

正式课堂使用平台 Cookie，经平台 `/api/session/*` BFF 调用学生服务。退出登录后可从课时目录恢复数据库中的学习记录。新提取的课时内容包含 3–8 个去重后的知识点。

## Pi 教学运行时

平台与学生端通过 SSE 处理课堂和课后教学命令，Python 托管本机 TypeScript 运行时并持久化会话。已保存的三类型连续对话可直接续聊。已完成的旧课堂仍可查看反馈、聊天记录和视频，早期非连续对话的未完成课堂需先确认重置。原有视频播放、课前知识点提取和课时内容绑定继续由 Python 管理。

本地安装需要 Node.js 22 或更新版本。在 `student_agent/pi_runtime` 执行 `npm ci`，再从仓库根目录运行 `.\start-local.ps1`。启动器会构建 Pi 运行时。若先运行 `-CheckOnly`，请在 `student_agent/pi_runtime` 执行 `npm run build`，供检查读取构建产物。验证流程见 [工单 10](../.scratch/student-pi-agent/issues/10-retire-legacy-executors-and-deploy-closure.md)。
