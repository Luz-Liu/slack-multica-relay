import { createHash } from "node:crypto";
import { Receiver } from "@upstash/qstash";
import { loadRelayConfig, type RelayConfig } from "./config.js";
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

const SLACK_ID = /^[A-Z][A-Z0-9]+$/u;
const TS = /^\d+\.\d+$/u;
const EMOJI_NAME = /^[a-z0-9_+\-]+$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const CONSUME_PATH = "/api/pushpin-task/consume";
const BJ_OFFSET_MS = 8 * 60 * 60 * 1000;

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
  const hit =
    record(payload) && payload.kind === "pushpin" && record(payload.event)
      ? matchPushpinTask(payload.teamId, payload.event, relay, setup)
      : undefined;
  if (!hit) return reply({ action: "ignored", reason: "policy_changed" });

  const { date, syntheticThreadTs } = bjDayFromTs(hit.eventTs);
  const threadEvent: SlackThreadEvent = {
    teamId: relay.teamId,
    channelId: setup.dmChannelId,
    messageTs: hit.eventTs,
    threadTs: syntheticThreadTs,
    senderUserId: hit.user,
    text: formatPushpinInstruction(hit, setup),
    mention: { type: "user", id: setup.ownerSlackUserId },
    dedupKey: `pushpin:${hit.channelId}:${hit.messageTs}:${hit.user}:${hit.reaction}`,
  };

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
    console.info("pushpin_task_dispatch", {
      ...result,
      sourceChannelId: hit.channelId,
      sourceMessageTs: hit.messageTs,
      date,
    });
    return reply({ ...result, date });
  } catch (error) {
    const code = error instanceof Error && /^[a-z_]+$/u.test(error.message) ? error.message : "pushpin_task_failed";
    console.warn("pushpin_task_dispatch", { reason: code, sourceMessageTs: hit.messageTs });
    return reply({ error: code, retryable: true }, 503);
  }
}
