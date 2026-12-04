# Slack → Multica Relay

在获准频道中 @真人或 User Group，把请求交给 Multica 的专用 Agent，执行环境可以是本地 Codex。适配 Vercel Functions 与 EdgeOne Cloud Functions，共用同一套处理逻辑。

## 链路

`Slack → 签名与准入校验 → KV 幂等加 👀 → QStash 持久化 → HTTP 200 → 消费函数 → Multica Issue → Agent/Runtime → Slack 回复`

- 支持 Slack `message` 与 `app_mention` 事件，只处理当前消息明确 mention 目标用户、User Group 或配置的 Bot 的事件。Team 必填；频道和发送者支持白名单（可设为 `all`）及黑名单，黑名单优先。作者过滤通过 `users.info(event.user)` 查询，默认将 `user.is_bot=true` 判为 Bot 并忽略；若显式配置 `SLACK_ALLOWED_BOT_SENDER_IDS`（仅支持逗号分隔的 Bot user ID，不支持 `all`，且禁止自身 `SLACK_BOT_USER_IDS` 自触发），命中的同 workspace 内部 Bot 可放行（仍受频道/发送者策略、黑名单与外部/停用校验约束）；真人作者即使带有 `bot_id`、`app_id` 或 `bot_message` 标记也继续处理。编辑/删除、普通讨论不触发。作者查询失败或响应无法确认身份时返回可重试 503，不添加 reaction、不入队。
- Bot 目标单独由 `SLACK_BOT_USER_IDS` 配置；消息包含 Bot mention 时，发送者还必须命中 `SLACK_BOT_ALLOWED_SENDER_IDS`，未配置该白名单时默认拒绝所有 Bot mention。只 mention 真人目标的消息继续使用原有发送者策略；入站和消费都会按正文检查 Bot mention，因此不依赖事件类型或新增队列字段。
- 私聊 Bot 无需 mention：`message.im` 事件（`channel_type=im`、频道 ID 以 `D` 开头）的事件授权方 `authorizations[].user_id` 命中 `SLACK_BOT_USER_IDS` 时视为指向该 Bot。私聊不受频道白名单限制，频道黑名单、发送者黑白名单与 `SLACK_BOT_ALLOWED_SENDER_IDS` 照常生效；消费端按 D 频道与 Bot mention 目标重新校验。
- 同一条真人消息可能同时收到 `message` 和 `app_mention`；两种事件按 Team、频道和 Slack `ts` 归一化，使用同一个去重键，不会创建重复任务。
- 通过准入校验的消息会在入队前尽力添加 `SLACK_REACTION_NAME`（默认 `eyes`）。reaction 先写入 90 天的 KV attempted 标记，再调用 Slack；并发重复 delivery 最多等待 750ms，完成、失败或结果不明后都不会再次尝试，失败可能因此没有 eyes，但不阻塞 QStash 派发。
- 消费函数不再添加 reaction，避免任务执行较晚时把 `typingcat` 或 `done` 等后续状态覆盖为 `eyes`。
- 入站等待有界的作者查询、reaction 尝试和 QStash 接收；队列负责后台投递及3次重试，耗尽后在其失败队列查看/重放。
- 每个 Slack thread 通过普通 Issue API 创建独立任务卡，不经过 Autopilot 同标题60秒去重。
- thread scope 包含 Workspace、Project、稳定的路由标识；默认不同 Agent/Team 不采用彼此的映射。
- 同 thread 后续消息追加评论。QStash 按 thread 限并发，Redis 锁与消息状态处理重投。
- 标题使用消息摘要与稳定的线程短标识；描述和后续评论分为原文引用、来源及 JSON 上下文，附件仅保留定位字段。
- 描述首行的 `relay-thread` 标记和 `relay-payload:v1` 数据区块用于 KV 映射过期后的恢复，请勿删除或修改。读取兼容历史裸 JSON；损坏的数据会停止恢复，不自动重新建卡。
- 写请求结果不明时先查回读；查不到则保留 ambiguous 错误，不盲目再次 POST。需要人工核对/重放，不承诺 exactly-once。
- `comment_persisted` 只表示评论保存，实际执行和原 thread 回复要分别验收。
- Prompt 真源为 [AGENT-PROMPT.md](AGENT-PROMPT.md)，需要明确同步到 Multica Agent instructions。Relay 不调用 Codex 或修改 Multica 源码。

## 本地验证

```bash
pnpm install --frozen-lockfile
pnpm test
pnpm lint
```

配置与两平台部署见 [搭建手册](SETUP-GUIDE.zh-CN.md)，契约边界见 [审查记录](REVIEW.md)。

## 状态与日志

日志记录关联标识、耗时和有限错误码。正文保存在队列和 Multica；Redis 保存线程/消息状态，不存 pending 正文。状态保留90天。内容级调试日志尚未启用，凭据不进入日志。

| 接口结果                | 含义                                                                   |
| ----------------------- | ---------------------------------------------------------------------- |
| 入站 accepted / HTTP200 | QStash 已接收，不代表 Agent 完成                                       |
| 入站 ignored / HTTP200  | 不满足触发范围                                                         |
| 入站503                 | 收件未确认，交给 Slack 重试                                            |
| 消费 created            | Issue 已创建或从回读恢复                                               |
| 消费 comment_persisted  | 后续评论已保存                                                         |
| 消费 duplicate          | 已处理的消息                                                           |
| 消费503                 | 保留队列重试/DLQ责任，原因包括 timeout、thread*lock_busy、ambiguous*\* |

`GET /api/health` 仅证明函数可响应。消费有45秒整体预算，部署函数上限60秒；作者查询最多 700ms，reaction 最多 750ms，队列发布最多 1800ms 且受入站剩余 2750ms 整体预算限制。平台冷启动、网络延迟与配额仍须实测。

## 迁移到 Multica Team

新任务设置 `MULTICA_ASSIGNEE_TYPE=squad`、`MULTICA_ASSIGNEE_ID=<Team UUID>`。Team Leader 负责分流，成员不会自动全部执行。未设置新参数时继续兼容 `MULTICA_AGENT_ID`。

已有部署迁移必须将 `MULTICA_THREAD_SCOPE_ID` 固定为原 Agent ID，长期保留；消费者 URL、Redis、Workspace 和 Project 不变。这样锁、消息状态、描述标记和标题标识保持兼容。过渡期可设置 `MULTICA_LEGACY_AGENT_ID=<原 Agent ID>`，只允许采用该旧归属，不能填其他 Agent。

先发布兼容代码，再配置 Team。按原 scope marker 核验历史任务，以 `multica issue assign <id> --to-id <Team UUID> --no-start` 迁移空闲任务；指派可能中断正在运行的任务，因此活动任务应完成后再迁移。不得改写原描述 marker 或清空 Redis。切换后等待旧请求结束并补查遗漏任务。过渡期旧任务仍可由原 Agent 处理；完成归属核验后可以移除 LEGACY 参数。旧版本回滚时也必须同时恢复任务归属，不能只回滚代码。

Team 指令只注入 Leader。子任务仍需主动结果交接和回复去重；`in_review` 保留人工验收，不能仅依赖 run completed 自动回复 Slack。Token、签名密钥保留 Secret；上述类型和 ID 使用可查看的 Config。

Team 模式不将旧 Agent 的配置快照当作实际执行模型：relay 的 `slack_reply_context` 标记为 unavailable、agentId 为 null；最终回复 Skill 应从实际运行记录获取模型与统计。


## 权限职责

Slack 验签、频道/发送者黑白名单和 Bot mention 准入在 Relay 集中执行。准入后的消息仍需由 Leader 判断是否请求处理、属于哪种意图；只在当前签名 profile 内确定动作，普通查询不获得修复权限。默认负责人、交接对象与恢复资格放服务器策略配置，不硬编码到 Team、Agent 或业务 Skill。

消费端为每次新消息生成事件绑定的 authorizationContext 和 HMAC authorizationProof；同 thread 续问使用当前策略。执行者通过 relay-authorization Skill 验证来源和委派动作子集。配置、签名和发布顺序见搭建手册第 7 节。
