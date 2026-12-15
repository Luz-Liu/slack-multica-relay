import { createHash } from "node:crypto";
import { Receiver } from "@upstash/qstash";
import { loadRelayConfig, type RelayConfig } from "./config.js";
import { verifySlackSignature } from "./signature.js";
import { UpstashThreadStore } from "./thread-store.js";
import {
  digest,
  routeSlackThreadEvent,
  type SlackThreadEvent,
} from "./thread-router.js";

/**
 * Slack `:pushpin:` 事件驱动收录入口。PUSHPIN_TASK_SETUP 未配置或非法时整体关闭，
 * 入站行为与原链路完全一致。
 *
 * 匹配 owner 的指定表情 reaction_added（兼容 user_events 与 bot_events，按
 * channel:ts:user:reaction 双层去重），按北京时间按日复用单个 Multica 收录 Issue，
 * 由本机 Agent 执行 `bot-tasks ingest-slack` 抓取完整上下文并发送 DM 确认。
 */
export interface PushpinTaskSetup {
  ownerSlackUserId: string;
  dmChannelId: string;
  reaction: string;
  projectId?: string;
  assigneeType?: "agent" | "squad";
  assigneeId?: string;
}

export interface PushpinReactionHit {
  channelId: string;
  messageTs: string;
  user: string;
  reaction: string;
  eventTs: string;
  itemUser?: string;
}

export type BotTaskAction = "done" | "cancel";

export interface BotTaskActionHit {
  action: BotTaskAction;
  taskId: string;
  userId: string;
  channelId: string;
  messageTs: string;
  actionTs: string;
  responseUrl?: string;
  message?: Record<string, unknown>;
}

const SLACK_ID = /^[A-Z][A-Z0-9]+$/u;
const TS = /^\d+\.\d+$/u;
const EMOJI_NAME = /^[a-z0-9_+\-]+$/u;
const TASK_ID = /^T-\d{3,6}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const ACTION_ID_MAP: Record<string, BotTaskAction> = {
  bot_task_done: "done",
  bot_task_cancel: "cancel",
};
const CONSUME_PATH = "/api/pushpin-task/consume";
const BJ_OFFSET_MS = 8 * 60 * 60 * 1000;
const MAX_INTERACTION_BODY_BYTES = 256 * 1024;
const RESPONSE_URL_BUDGET_MS = 1000;

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** 解析开关；未设置返回 undefined，格式错误抛错（调用方按关闭处理）。 */
export function pushpinTaskSetup(raw: string | undefined): PushpinTaskSetup | undefined {
  if (raw === undefined || !raw.trim()) return undefined;
  const value: unknown = JSON.parse(raw);
  if (!record(value)) throw new Error("invalid_pushpin_task_setup");
  const assigneeType = value.assigneeType;
  if (
    typeof value.ownerSlackUserId !== "string" || !SLACK_ID.test(value.ownerSlackUserId) ||
    typeof value.dmChannelId !== "string" || !SLACK_ID.test(value.dmChannelId) ||
    (value.reaction !== undefined && (typeof value.reaction !== "string" || !EMOJI_NAME.test(value.reaction))) ||
    (value.projectId !== undefined && (typeof value.projectId !== "string" || !UUID.test(value.projectId))) ||
    (assigneeType !== undefined && assigneeType !== "agent" && assigneeType !== "squad") ||
    (value.assigneeId !== undefined && (typeof value.assigneeId !== "string" || !UUID.test(value.assigneeId)))
  )
    throw new Error("invalid_pushpin_task_setup");
  if ((assigneeType !== undefined) !== (value.assigneeId !== undefined))
    throw new Error("invalid_pushpin_task_setup");
  return {
    ownerSlackUserId: value.ownerSlackUserId,
    dmChannelId: value.dmChannelId,
    reaction: value.reaction ?? "pushpin",
    ...(value.projectId !== undefined ? { projectId: value.projectId } : {}),
    ...(assigneeType !== undefined && value.assigneeId !== undefined
      ? { assigneeType, assigneeId: value.assigneeId }
      : {}),
  };
}

function loadSetup(env: NodeJS.ProcessEnv): PushpinTaskSetup | undefined {
  try {
    return pushpinTaskSetup(env.PUSHPIN_TASK_SETUP);
  } catch {
    console.warn("pushpin_task", { reason: "invalid_pushpin_task_setup" });
    return undefined;
  }
}

/** 纯字段匹配：owner 给任意非屏蔽频道消息贴上目标表情时返回命中信息。 */
export function matchPushpinTask(
  teamId: unknown,
  event: Record<string, unknown>,
  relay: Pick<RelayConfig, "teamId" | "blockedChannelIds" | "blockedSenderIds">,
  setup: PushpinTaskSetup,
): PushpinReactionHit | undefined {
  const item = event.item;
  if (
    teamId !== relay.teamId ||
    event.type !== "reaction_added" ||
    event.reaction !== setup.reaction ||
    event.user !== setup.ownerSlackUserId ||
    relay.blockedSenderIds.has(event.user) ||
    !record(item) ||
    item.type !== "message" ||
    typeof item.channel !== "string" ||
    !SLACK_ID.test(item.channel) ||
    relay.blockedChannelIds.has(item.channel) ||
    typeof item.ts !== "string" ||
    !TS.test(item.ts) ||
    typeof event.event_ts !== "string" ||
    !TS.test(event.event_ts)
  )
    return undefined;
  const itemUser =
    typeof event.item_user === "string" && SLACK_ID.test(event.item_user)
      ? event.item_user
      : undefined;
  return {
    channelId: item.channel,
    messageTs: item.ts,
    user: event.user,
    reaction: event.reaction,
    eventTs: event.event_ts,
    ...(itemUser ? { itemUser } : {}),
  };
}

/** 按北京时间自然日归桶，同一天多次钉选复用同一收录 Issue，次日自动起新上下文。 */
export function bjDayFromTs(eventTs: string): { date: string; syntheticThreadTs: string } {
  const sec = Number.parseFloat(eventTs);
  const ms = Number.isFinite(sec) ? sec * 1000 : Date.now();
  const bj = new Date(ms + BJ_OFFSET_MS);
  const y = String(bj.getUTCFullYear());
  const m = String(bj.getUTCMonth() + 1).padStart(2, "0");
  const d = String(bj.getUTCDate()).padStart(2, "0");
  return { date: `${y}-${m}-${d}`, syntheticThreadTs: `${y}${m}${d}.000000` };
}

export function pushpinInboxTitle(date: string, event: SlackThreadEvent, scope: string): string {
  const identity = createHash("sha256")
    .update(`${scope}:${event.teamId}:${event.channelId}:${event.threadTs}`)
    .digest("hex")
    .slice(0, 16);
  return `Pushpin TODO Inbox · ${date} · [${identity}]`;
}

export function formatPushpinInstruction(hit: PushpinReactionHit, setup: PushpinTaskSetup): string {
  const itemUserArg = hit.itemUser ? ` --item-user ${hit.itemUser}` : "";
  const lines = [
    `[pushpin-task:v1] Luz 在 Slack 给一条消息贴了 :${hit.reaction}:，请按 \`bot-tasks\` skill 收录为本地待办（仅收录，不要自动建 Jira 单，也不要直接开始执行原消息里的需求）：`,
    `- source_channel: ${hit.channelId}`,
    `- source_ts: ${hit.messageTs}`,
    ...(hit.itemUser ? [`- item_user: ${hit.itemUser}`] : []),
    `- dm_channel: ${setup.dmChannelId}`,
    `- 执行命令：\`/Users/luz/.local/bin/bot-tasks ingest-slack --channel ${hit.channelId} --ts ${hit.messageTs}${itemUserArg} --dm-channel ${setup.dmChannelId} --notify-dm\``,
    `- 说明：命令会使用本机 SLACK_USER_TOKEN 抓完整 thread 快照并自动往 DM 发确认；禁止往原频道回复，也不要再重复发送第二条 DM 确认。`,
  ];
  return lines.join("\n");
}

async function publishPushpinTask(
  relay: RelayConfig,
  fetchImpl: typeof fetch,
  body: unknown,
  deduplicationId: string,
  flowControlKey: string,
): Promise<boolean> {
  const consumer = new URL(CONSUME_PATH, relay.consumerUrl).href;
  const response = await fetchImpl(relay.queueUrl + "/v2/publish/" + consumer, {
    method: "POST",
    headers: {
      authorization: `Bearer ${relay.queueToken}`,
      "content-type": "application/json",
      "Upstash-Deduplication-Id": deduplicationId,
      "Upstash-Retries": "3",
      "Upstash-Timeout": "50s",
      "Upstash-Flow-Control-Key": flowControlKey,
      "Upstash-Flow-Control-Value": "parallelism=1",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(1800),
  });
  return response.ok;
}

/** reaction_added 入口：未启用或不匹配时返回 undefined，交由后续 handler（如 deploy-close）处理。 */
export async function admitPushpinTask(
  body: Record<string, unknown>,
  relay: RelayConfig,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
): Promise<Response | undefined> {
  const setup = loadSetup(env);
  if (!setup || !record(body.event)) return undefined;
  const hit = matchPushpinTask(body.team_id, body.event, relay, setup);
  if (!hit) return undefined;
  const published = await publishPushpinTask(
    relay,
    fetchImpl,
    { kind: "pushpin", teamId: relay.teamId, event: body.event },
    digest(`pushpin-task:${hit.channelId}:${hit.messageTs}:${hit.user}:${hit.reaction}`),
    digest(`pushpin-task:inbox:${setup.ownerSlackUserId}`),
  );
  if (!published)
    return Response.json({ error: "pushpin_task_queue_unavailable", retryable: true }, { status: 503 });
  console.info("pushpin_task_admission", {
    channelId: hit.channelId,
    messageTs: hit.messageTs,
    reaction: hit.reaction,
  });
  return Response.json({ action: "pushpin_task_accepted", channelId: hit.channelId, messageTs: hit.messageTs });
}

function reply(value: unknown, status = 200): Response {
  return Response.json(value, { status });
}

function isValidSlackResponseUrl(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.hostname === "hooks.slack.com";
  } catch {
    return false;
  }
}

export function matchBotTaskInteraction(
  payload: Record<string, unknown>,
  relay: Pick<RelayConfig, "teamId" | "blockedChannelIds" | "blockedSenderIds">,
  setup: PushpinTaskSetup,
): BotTaskActionHit | undefined {
  if (payload.type !== "block_actions") return undefined;
  const teamObj = record(payload.team) ? payload.team : undefined;
  const userObj = record(payload.user) ? payload.user : undefined;
  const channelObj = record(payload.channel) ? payload.channel : undefined;
  const containerObj = record(payload.container) ? payload.container : undefined;
  const messageObj = record(payload.message) ? payload.message : undefined;
  const teamId =
    typeof teamObj?.id === "string"
      ? teamObj.id
      : typeof userObj?.team_id === "string"
        ? userObj.team_id
        : undefined;
  const userId = typeof userObj?.id === "string" ? userObj.id : undefined;
  const channelId =
    typeof channelObj?.id === "string"
      ? channelObj.id
      : typeof containerObj?.channel_id === "string"
        ? containerObj.channel_id
        : undefined;
  const messageTs =
    typeof messageObj?.ts === "string"
      ? messageObj.ts
      : typeof containerObj?.message_ts === "string"
        ? containerObj.message_ts
        : undefined;
  const actions = Array.isArray(payload.actions) ? payload.actions : [];
  const firstAction = actions.length > 0 && record(actions[0]) ? actions[0] : undefined;
  const actionId = typeof firstAction?.action_id === "string" ? firstAction.action_id : "";
  const mappedAction = ACTION_ID_MAP[actionId];
  const taskId = typeof firstAction?.value === "string" ? firstAction.value.trim().toUpperCase() : "";
  const rawActionTs =
    typeof firstAction?.action_ts === "string" && TS.test(firstAction.action_ts)
      ? firstAction.action_ts
      : messageTs;

  if (
    teamId !== relay.teamId ||
    !userId ||
    userId !== setup.ownerSlackUserId ||
    relay.blockedSenderIds.has(userId) ||
    !channelId ||
    channelId !== setup.dmChannelId ||
    relay.blockedChannelIds.has(channelId) ||
    !mappedAction ||
    !TASK_ID.test(taskId) ||
    !messageTs ||
    !TS.test(messageTs) ||
    !rawActionTs ||
    !TS.test(rawActionTs)
  ) {
    return undefined;
  }

  return {
    action: mappedAction,
    taskId,
    userId,
    channelId,
    messageTs,
    actionTs: rawActionTs,
    ...(isValidSlackResponseUrl(payload.response_url) ? { responseUrl: payload.response_url } : {}),
    ...(messageObj ? { message: messageObj } : {}),
  };
}

function transformTerminalMrkdwn(raw: string, action: BotTaskAction, taskId: string): string {
  const icon = action === "done" ? "✅" : "⚪";
  const suffix = action === "done" ? "（已完成）" : "（已取消）";
  const trimmed = raw.trim();
  const prefixRe = /^(?:📌|🔄|⏸️|✅|⚪|:pushpin:|:white_check_mark:|:white_circle:)\s*\*T-\d+\*(?:（[^）]*）)?｜/u;
  if (prefixRe.test(trimmed)) {
    return trimmed.replace(prefixRe, `${icon} *${taskId}*${suffix}｜`);
  }
  return trimmed ? `${icon} *${taskId}*${suffix}｜${trimmed}` : `${icon} *${taskId}*${suffix}`;
}

export function buildTerminalCardUpdate(hit: BotTaskActionHit): {
  replace_original: true;
  text: string;
  blocks: Record<string, unknown>[];
} {
  const rawBlocks = Array.isArray(hit.message?.blocks) ? hit.message.blocks : [];
  const rawFallback = typeof hit.message?.text === "string" ? hit.message.text : "";
  const updatedBlocks: Record<string, unknown>[] = [];
  let updatedFirstSection = false;
  let updatedText = transformTerminalMrkdwn(rawFallback, hit.action, hit.taskId);

  for (const blk of rawBlocks) {
    if (!record(blk)) continue;
    if (blk.type === "actions") continue;
    if (!updatedFirstSection && blk.type === "section" && record(blk.text) && typeof blk.text.text === "string") {
      const nextText = transformTerminalMrkdwn(blk.text.text, hit.action, hit.taskId);
      updatedText = nextText;
      updatedFirstSection = true;
      updatedBlocks.push({
        type: "section",
        text: { type: "mrkdwn", text: nextText },
      });
      continue;
    }
    updatedBlocks.push(blk);
  }

  if (updatedBlocks.length === 0) {
    updatedBlocks.push({
      type: "section",
      text: { type: "mrkdwn", text: updatedText },
    });
  }

  return {
    replace_original: true,
    text: updatedText,
    blocks: updatedBlocks,
  };
}

export function formatBotTaskActionInstruction(hit: {
  action: BotTaskAction;
  taskId: string;
  channelId: string;
  messageTs: string;
}): string {
  const cmd =
    hit.action === "done"
      ? `/Users/luz/.local/bin/bot-tasks done ${hit.taskId} --note "Slack DM 卡片点击完成"`
      : `/Users/luz/.local/bin/bot-tasks cancel ${hit.taskId} --reason "Slack DM 卡片点击取消"`;
  return [
    `[bot-task-action:v1] Luz 在 Slack DM 任务卡点击了正向按钮（action=${hit.action}, task_id=${hit.taskId}），请按 \`bot-tasks\` skill 静默同步本地状态（不要回复原频道，也不要往 DM 发新消息）：`,
    `- task_id: ${hit.taskId}`,
    `- action: ${hit.action}`,
    `- dm_channel: ${hit.channelId}`,
    `- dm_message_ts: ${hit.messageTs}`,
    `- 执行命令：\`${cmd}\``,
  ].join("\n");
}

/** Slack Interactivity（block_actions）入口：验签 + 仅认 owner → 入队同步本机 + 立即清空 DM 卡片按钮。 */
export async function acceptSlackInteraction(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405);
  let relay: RelayConfig;
  try {
    relay = loadRelayConfig(env);
  } catch {
    return reply({ error: "relay_not_configured" }, 500);
  }
  const setup = loadSetup(env);
  if (!setup) return reply({ action: "disabled" });

  const raw = await request.text();
  if (Buffer.byteLength(raw, "utf8") > MAX_INTERACTION_BODY_BYTES) {
    return reply({ error: "body_too_large" }, 413);
  }
  if (
    !verifySlackSignature(
      raw,
      request.headers.get("x-slack-request-timestamp") ?? undefined,
      request.headers.get("x-slack-signature") ?? undefined,
      relay.signingSecret,
    )
  ) {
    return reply({ error: "invalid_signature" }, 401);
  }

  const payloadParam = new URLSearchParams(raw).get("payload");
  if (!payloadParam) return reply({ error: "invalid_payload" }, 400);
  let payload: unknown;
  try {
    payload = JSON.parse(payloadParam);
  } catch {
    return reply({ error: "invalid_payload" }, 400);
  }
  if (!record(payload)) return reply({ error: "invalid_payload" }, 400);

  const hit = matchBotTaskInteraction(payload, relay, setup);
  if (!hit) return reply({ action: "ignored" });

  const published = await publishPushpinTask(
    relay,
    fetchImpl,
    {
      kind: "bot_task_action",
      teamId: relay.teamId,
      action: hit.action,
      taskId: hit.taskId,
      userId: hit.userId,
      channelId: hit.channelId,
      messageTs: hit.messageTs,
      actionTs: hit.actionTs,
    },
    digest(`bot-task-action:${hit.taskId}:${hit.action}:${hit.messageTs}`),
    digest(`pushpin-task:inbox:${setup.ownerSlackUserId}`),
  );
  if (!published) {
    return reply({ error: "bot_task_action_queue_unavailable", retryable: true }, 503);
  }

  let cardUpdated = false;
  if (hit.responseUrl) {
    try {
      const updateResp = await fetchImpl(hit.responseUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(buildTerminalCardUpdate(hit)),
        signal: AbortSignal.timeout(RESPONSE_URL_BUDGET_MS),
      });
      cardUpdated = updateResp.ok;
    } catch {
      cardUpdated = false;
    }
  }

  console.info("bot_task_interaction_admission", {
    taskId: hit.taskId,
    action: hit.action,
    messageTs: hit.messageTs,
    cardUpdated,
  });
  return new Response("", { status: 200 });
}

function matchQueuedBotTaskAction(
  payload: Record<string, unknown>,
  relay: Pick<RelayConfig, "teamId" | "blockedChannelIds" | "blockedSenderIds">,
  setup: PushpinTaskSetup,
): { action: BotTaskAction; taskId: string; userId: string; channelId: string; messageTs: string; actionTs: string } | undefined {
  if (payload.kind !== "bot_task_action") return undefined;
  const action = payload.action === "done" || payload.action === "cancel" ? payload.action : undefined;
  const taskId = typeof payload.taskId === "string" ? payload.taskId : "";
  const userId = typeof payload.userId === "string" ? payload.userId : "";
  const channelId = typeof payload.channelId === "string" ? payload.channelId : "";
  const messageTs = typeof payload.messageTs === "string" ? payload.messageTs : "";
  const actionTs = typeof payload.actionTs === "string" ? payload.actionTs : "";
  if (
    payload.teamId !== relay.teamId ||
    !action ||
    !TASK_ID.test(taskId) ||
    userId !== setup.ownerSlackUserId ||
    relay.blockedSenderIds.has(userId) ||
    channelId !== setup.dmChannelId ||
    relay.blockedChannelIds.has(channelId) ||
    !TS.test(messageTs) ||
    !TS.test(actionTs)
  ) {
    return undefined;
  }
  return { action, taskId, userId, channelId, messageTs, actionTs };
}

export async function consumePushpinTask(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405);
  let relay: RelayConfig;
  try {
    relay = loadRelayConfig(env);
  } catch {
    return reply({ error: "relay_not_configured" }, 500);
  }
  const setup = loadSetup(env);
  if (!setup) return reply({ action: "disabled" });
  const raw = await request.text();
  if (raw.length > 64 * 1024) return reply({ error: "too_large" }, 413);
  try {
    const valid = await new Receiver({
      currentSigningKey: relay.queueCurrentSigningKey,
      nextSigningKey: relay.queueNextSigningKey,
      devMode: false,
    }).verify({
      body: raw,
      signature: request.headers.get("upstash-signature") ?? "",
      url: new URL(CONSUME_PATH, relay.consumerUrl).href,
    });
    if (!valid) return reply({ error: "invalid_signature" }, 401);
  } catch {
    return reply({ error: "invalid_signature" }, 401);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return reply({ error: "invalid_event" }, 400);
  }

  let date: string;
  let threadEvent: SlackThreadEvent;
  let logMeta: Record<string, unknown>;

  const pushpinHit =
    record(payload) && payload.kind === "pushpin" && record(payload.event)
      ? matchPushpinTask(payload.teamId, payload.event, relay, setup)
      : undefined;
  const actionHit =
    !pushpinHit && record(payload) ? matchQueuedBotTaskAction(payload, relay, setup) : undefined;

  if (pushpinHit) {
    const day = bjDayFromTs(pushpinHit.eventTs);
    date = day.date;
    threadEvent = {
      teamId: relay.teamId,
      channelId: setup.dmChannelId,
      messageTs: pushpinHit.eventTs,
      threadTs: day.syntheticThreadTs,
      senderUserId: pushpinHit.user,
      text: formatPushpinInstruction(pushpinHit, setup),
      mention: { type: "user", id: setup.ownerSlackUserId },
      dedupKey: `pushpin:${pushpinHit.channelId}:${pushpinHit.messageTs}:${pushpinHit.user}:${pushpinHit.reaction}`,
    };
    logMeta = { sourceChannelId: pushpinHit.channelId, sourceMessageTs: pushpinHit.messageTs, date };
  } else if (actionHit) {
    const day = bjDayFromTs(actionHit.actionTs);
    date = day.date;
    threadEvent = {
      teamId: relay.teamId,
      channelId: setup.dmChannelId,
      messageTs: actionHit.actionTs,
      threadTs: day.syntheticThreadTs,
      senderUserId: actionHit.userId,
      text: formatBotTaskActionInstruction(actionHit),
      mention: { type: "user", id: setup.ownerSlackUserId },
      dedupKey: `bot-task-action:${actionHit.taskId}:${actionHit.action}:${actionHit.messageTs}`,
    };
    logMeta = { taskId: actionHit.taskId, taskAction: actionHit.action, messageTs: actionHit.messageTs, date };
  } else {
    return reply({ action: "ignored", reason: "policy_changed" });
  }

  try {
    const deadline = AbortSignal.timeout(45000);
    const boundedFetch: typeof fetch = (input, init = {}) =>
      fetchImpl(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, deadline]) : deadline });
    const { multicaThreadScopeId: _scope, multicaLegacyAgentId: _legacy, ...base } = relay;
    const result = await routeSlackThreadEvent(
      threadEvent,
      {
        ...base,
        ...(setup.projectId ? { multicaProjectId: setup.projectId } : {}),
        ...(setup.assigneeType && setup.assigneeId
          ? { multicaAssigneeType: setup.assigneeType, multicaAssigneeId: setup.assigneeId }
          : {}),
        store: new UpstashThreadStore(relay.kvRestApiUrl, relay.kvRestApiToken, boundedFetch),
        formatTitle: (e, scope) => pushpinInboxTitle(date, e, scope),
      },
      boundedFetch,
    );
    console.info("pushpin_task_dispatch", { ...result, ...logMeta });
    return reply({ ...result, date });
  } catch (error) {
    const code = error instanceof Error && /^[a-z_]+$/u.test(error.message) ? error.message : "pushpin_task_failed";
    console.warn("pushpin_task_dispatch", { reason: code, ...logMeta });
    return reply({ error: code, retryable: true }, 503);
  }
}
