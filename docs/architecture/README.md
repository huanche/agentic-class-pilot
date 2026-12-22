# Agentic Class Pilot 本地重构

本分支在独立工作树中运行。教师、学生、管理页面共用 Next.js，浏览器只调用同源 /api。Next.js 负责转发，业务校验和写库由 NestJS 处理。模型默认使用模拟输出，合成语音、渲染、编码、解码校验使用本地程序。旧目录保留供原功能回归和数据核对。

- [API 和事件协议](./api.md)
- [新旧功能与数据兼容](../migration/README.md)
- [部署、验证与回滚](../deployment/README.md)
- [实测报告与未解决项](../testing/README.md)

## 系统架构

```mermaid
flowchart TB
  U[教师 / 学生 / 管理员] --> N[Next.js App Router]
  N -->|同源 REST| A[NestJS API]
  A -->|权限、事务、Drizzle| P[(PostgreSQL pilot)]
  P -->|Outbox| R[独立 Relay]
  R -->|只投递任务编号和执行版本| B[(Redis + BullMQ)]
  B --> T[教师 Pi Worker]
  B --> S[学生 Pi Worker]
  B --> G[资料与课件 Worker]
  B --> V[语音 Worker]
  B --> M[录像 Worker]
  T & S & G --> L[模型和调用回执]
  L --> P
  V --> W[本地合成或 TTS 服务]
  M --> C[Chromium / ONLYOFFICE / FFmpeg]
  G & V & M --> F[本地卷或 S3]
  G & V & M & T & S -->|校验版本后提交| P
  P -->|事件表 + LISTEN/NOTIFY| A
  A -->|SSE| N
```

## 任务可靠性

```mermaid
sequenceDiagram
  participant B as 教师浏览器
  participant A as NestJS
  participant D as PostgreSQL
  participant R as Relay
  participant Q as Redis / BullMQ
  participant W as 独立 Worker
  B->>A: 生成课件和 Idempotency-Key
  A->>D: 一个事务写入草稿、任务、Outbox、首事件
  alt 事务失败
    A-->>B: 返回错误，不接受任务
  else 事务成功
    A-->>B: 任务 ID 和持久状态
    R->>D: 行锁领取待投递记录
    R->>Q: add，任务 ID 加执行版本
    alt Redis 不可用
      R->>D: 保持 pending_dispatch 并退避
    else 队列确认
      R->>D: 写入 sent_at、queued 和事件
      Q->>W: 按优先级与并发分配
      W->>D: 校验权限和版本，领取执行令牌，按期续租
      W->>W: 执行，验证，写入内容寻址文件
      W->>D: 再验令牌、版本和取消状态，提交结果及下游任务
      D-->>A: 事务提交后唤醒订阅
      A-->>B: 按事件 ID 发送并支持断线续读
    end
  end
```

投递可以重复，业务提交受约束。相同组织、用户、幂等键只允许一个任务，入参哈希不同时返回冲突。不同执行尝试共享业务任务，按类型、资源和资源版本再次去重。队列中的任务编号形如 UUID-v2。删除已完成的队列记录不会删除上述约束。

Relay 只投递和对账。缺失的排队任务或租约过期的执行会重新核查 BullMQ 状态，必要时增加执行版本。旧进程写入前还要持有同一个随机令牌。取消通过数据库通知和续租双重检查。重试由 BullMQ 指数退避并加入抖动。等待审核时释放 Worker，教师确认大纲后在一次事务内创建页面和下游任务。外部调用有不确定性，已开始但响应未知时暂停，需先核对供应商结果。

## 业务数据关系

```mermaid
erDiagram
  ORGANIZATION ||--o{ ACCOUNT : contains
  ACCOUNT ||--o{ LOGIN_SESSION : authenticates
  ACCOUNT ||--o{ COURSE : teaches
  ACCOUNT ||--o{ MEMBER : joins
  COURSE ||--o{ MEMBER : includes
  COURSE ||--o{ MATERIAL : holds
  ASSET ||--o{ MATERIAL : indexes
  MATERIAL ||--o{ DRAFT : generates
  DRAFT ||--o{ SOURCE_PREVIEW : previews
  DRAFT ||--o{ PAGE : contains
  PAGE ||--o{ PAGE_HISTORY : archives
  DRAFT ||--o{ PUBLICATION : freezes
  COURSE ||--o{ PUBLICATION : versions
  PUBLICATION ||--o{ LEARNING : tracks
  PUBLICATION ||--o{ SCORE : grades
  ACCOUNT ||--o{ CONVERSATION : owns
  CONVERSATION ||--o{ MESSAGE : orders
  COURSE ||--o{ TASK : scopes
  TASK ||--|{ OUTBOX : dispatches
  TASK ||--|{ EVENT : journals
  TASK ||--o{ MODEL_CALL : meters
  TASK ||--o| TEACHER_GRANT : authorizes
  ACCOUNT ||--o{ AUDIT : acts
```

发布快照固定课程、草稿和版本。页面编辑归档前一个版本并清空该页旧的输出引用。课程指针只在发布确认且所有页面验证完成时切换。学生访问按当前发布快照校验，版本切换后旧学习记录保留，旧客户端收到 PUBLICATION_CHANGED 后应重新读取课程。

## Pi 智能体

```mermaid
flowchart LR
  M[带会话版本的消息] --> F{成员与版本校验}
  F -->|同一会话已运行| X[409]
  F -->|教师| T[teacher-agent]
  F -->|学生| S[student-agent]
  T --> TH[教师工具与课程资料]
  S --> SH[本人的进度和已发布内容]
  TH & SH --> A[逐轮创建 Pi Agent]
  A --> C[近期消息、摘要与限长上下文]
  C --> L[模型选择、配额和调用回执]
  L --> E[合并文本片段与工具事件]
  E --> D[校验令牌后提交回复与摘要]
  D --> G{存在教师明确授权且调用对应工具}
  G -->|是| Q[同一事务创建大纲或视频任务]
  G -->|否| Z[结束本轮]
  Q --> Z
```

每轮加载最多 13 条最近消息，历史文本限 9000 字符，摘要限 1800 字符，课程上下文限 4500 字符。使用字符截断与模型调用后用量记录，尚无模型专用的逐 token 精算或语义摘要。学生工具不给出未提交的答案，教师写入工具没有可由模型自由改写的参数。对话对象、订阅和中止句柄均在执行结束后释放。
