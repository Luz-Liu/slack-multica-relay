import { admitDuty } from "./duty-http.js";
import { admitDeployClose, admitDeployConfirm } from "./deploy-close.js";
import { admitPushpinTask } from "./pushpin-task.js";
import { Receiver } from "@upstash/qstash";
import { loadRelayConfig, type RelayConfig } from "./config.js";
import { verifySlackSignature } from "./signature.js";
import {
  findTargetMention,
  findUserMention,
  isDirectMessageChannel,
  isSupportedMessage,
  type MentionMatch,
  type SlackMessageEvent,
} from "./mentions.js";
import {
  isExternalOrGuest,
  lookupSlackAuthor,
  SlackAuthorLookupError,
} from "./slack-author.js";
import {
  ensureSlackReaction,
  REACTION_ATTEMPT_BUDGET_MS,
  reactionErrorDetails,
} from "./reaction.js";
import {
  routeSlackThreadEvent,
  digest,
  threadKey,
  messageKey,
  type SlackThreadEvent,
} from "./thread-router.js";
import { UpstashThreadStore } from "./thread-store.js";
import { threadScopeId } from "./multica-api.js";

export const ADMISSION_BUDGET_MS = 2750;
export const QUEUE_PUBLISH_BUDGET_MS = 1800;

export function json(value: unknown, status = 200): Response {
  return Response.json(value, { status });
}
async function readBody(request: Request): Promise<string> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.length;
      if (bytes > 256 * 1024) throw new Error("body_too_large");
      parts.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(parts).toString("utf8");
}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function configuredTargetMention(
  text: string,
  config: RelayConfig,
) {
  return (
    findTargetMention(text, config.targetUserIds, config.targetSubteamIds) ??
    findUserMention(text, config.botUserIds)
  );
}
/** 私聊 Bot：事件授权方中的 Bot user ID 必须是已配置的 Bot 目标。 */
function directBotMention(
  body: Record<string, unknown>,
  event: Record<string, unknown>,
  config: RelayConfig,
): MentionMatch | undefined {
  if (
    event.channel_type !== "im" ||
    typeof event.channel !== "string" ||
    !isDirectMessageChannel(event.channel) ||
    !Array.isArray(body.authorizations)
  )
    return undefined;
  for (const authorization of body.authorizations) {
    if (
      record(authorization) &&
      typeof authorization.user_id === "string" &&
      config.botUserIds.has(authorization.user_id)
    )
      return { type: "user", id: authorization.user_id };
  }
  return undefined;
}
function isDirectBotEvent(
  event: SlackThreadEvent,
  config: RelayConfig,
): boolean {
  return (
    isDirectMessageChannel(event.channelId) &&
    event.mention.type === "user" &&
    config.botUserIds.has(event.mention.id)
  );
}
function admitted(event: SlackThreadEvent, config: RelayConfig): boolean {
  // 私聊频道是每个用户独立的 D 频道，不走频道白名单；发送者与 Bot 发送者白名单照常生效。
  const direct = isDirectBotEvent(event, config);
  const botAddressed =
    direct || !!findUserMention(event.text, config.botUserIds);
  return (
    event.teamId === config.teamId &&
    (direct ||
      config.allowAllChannels ||
      config.allowedChannelIds.has(event.channelId)) &&
    !config.blockedChannelIds.has(event.channelId) &&
    (config.allowAllSenders || config.allowedSenderIds.has(event.senderUserId)) &&
    !config.blockedSenderIds.has(event.senderUserId) &&
    (direct || !!configuredTargetMention(event.text, config)) &&
    (!botAddressed ||
      config.botAllowAllSenders ||
      config.botAllowedSenderIds.has(event.senderUserId))
  );
}
function reactionStateKey(
  event: SlackThreadEvent,
  config: RelayConfig,
): string {
  const scope = digest(
    config.multicaWorkspaceId +
      ":" +
      config.multicaProjectId +
      ":" +
      threadScopeId(config),
  );
  return `relay:${scope}:reaction:${digest(messageKey(event))}`;
}
function reactionFetch(
  fetchImpl: typeof fetch,
  deadline: AbortSignal,
): typeof fetch {
  return (input, init = {}) =>
    fetchImpl(input, {
      ...init,
      signal: init.signal
        ? AbortSignal.any([init.signal, deadline])
        : deadline,
    });
}
async function acknowledgeSlackMessage(
  event: SlackThreadEvent,
  config: RelayConfig,
  fetchImpl: typeof fetch,
): Promise<"reacted" | "skipped"> {
  const deadline = AbortSignal.timeout(REACTION_ATTEMPT_BUDGET_MS);
  const boundedFetch = reactionFetch(fetchImpl, deadline);
  return ensureSlackReaction(
    reactionStateKey(event, config),
    config.slackReactionToken,
    event.channelId,
    event.messageTs,
    config.slackReactionName,
    new UpstashThreadStore(
      config.kvRestApiUrl,
      config.kvRestApiToken,
      boundedFetch,
    ),
    boundedFetch,
  );
}
function parsedEvent(value: unknown): SlackThreadEvent {
  if (
    !record(value) ||
    ["teamId", "channelId", "senderUserId"].some(
      (k) =>
        typeof value[k] !== "string" ||
        !/^[A-Z][A-Z0-9]+$/u.test(value[k] as string),
    ) ||
    ["messageTs", "threadTs"].some(
      (k) =>
        typeof value[k] !== "string" || !/^\d+\.\d+$/u.test(value[k] as string),
    ) ||
    typeof value.text !== "string" ||
    !record(value.mention) ||
    !["user", "subteam"].includes(String(value.mention.type)) ||
    typeof value.mention.id !== "string"
  )
    throw new Error("invalid_event");
  return value as unknown as SlackThreadEvent;
}
function reason(error: unknown): string {
  if (
    error instanceof Error &&
    ["TimeoutError", "AbortError"].includes(error.name)
  )
    return "timeout";
  const codes = [
    "body_too_large",
    "invalid_event",
    "thread_lock_busy",
    "ambiguous_issue_create",
    "ambiguous_comment_create",
    "invalid_thread_state",
    "ambiguous_issue_mapping",
    "invalid_issue_scope",
    "issue_lookup_limit",
    "comment_lookup_limit",
    "multica_http_error",
    "invalid_multica_response",
    "invalid_comment_cursor",
  ];
  return error instanceof Error && codes.includes(error.message)
    ? error.message
    : "upstream_failed";
}
export async function acceptSlack(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const start = Date.now();
  if (request.method !== "POST")
    return json({ error: "method_not_allowed" }, 405);
  let config: RelayConfig;
  try {
    config = loadRelayConfig(env);
  } catch {
    return json({ error: "relay_not_configured" }, 500);
  }
  let raw: string;
  try {
    raw = await readBody(request);
  } catch {
    return json({ error: "body_too_large" }, 413);
  }
  if (
    !verifySlackSignature(
      raw,
      request.headers.get("x-slack-request-timestamp") ?? undefined,
      request.headers.get("x-slack-signature") ?? undefined,
      config.signingSecret,
    )
  ) {
    console.warn("relay_admission", {
      reason: "invalid_slack_signature",
      hasTimestamp: request.headers.has("x-slack-request-timestamp"),
      hasSignature: request.headers.has("x-slack-signature"),
      contentType: request.headers.get("content-type") ?? "missing",
      bodyBytes: Buffer.byteLength(raw),
    });
    return json({ error: "invalid_slack_signature" }, 401);
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  if (!record(body)) return json({ error: "invalid_envelope" }, 400);
  if (body.type === "url_verification" && typeof body.challenge === "string")
    return json({ challenge: body.challenge });
  if (
    body.type === "event_callback" &&
    record(body.event) &&
    body.event.type === "reaction_added"
  ) {
    try {
      const pushpin = await admitPushpinTask(body, config, env, fetchImpl);
      if (pushpin) return pushpin;
    } catch {
      return json({ error: "pushpin_task_admission_failed", retryable: true }, 503);
    }
    try {
      return await admitDeployConfirm(body, config, env, fetchImpl);
    } catch {
      return json({ error: "deploy_close_admission_failed", retryable: true }, 503);
    }
  }
  if (
    body.type !== "event_callback" ||
    !record(body.event) ||
    !isSupportedMessage(body.event as SlackMessageEvent)
  )
    return json({ action: "ignored" });
  try {
    // 发布关单窄入口：仅 DEPLOY_CLOSE_SETUP 配置且精确命中时绕过 mention/bot 过滤。
    const deploy = await admitDeployClose(body, config, env, fetchImpl);
    if (deploy) return deploy;
  } catch {
    return json({ error: "deploy_close_admission_failed", retryable: true }, 503);
  }
  try {
    const duty = await admitDuty(body, config, env, fetchImpl);
    if (duty) return duty;
  } catch {
    return json({ error: "duty_admission_failed", retryable: true }, 503);
  }
  const event = body.event;
  const mention =
    configuredTargetMention(event.text as string, config) ??
    directBotMention(body, event, config);
  if (!mention) return json({ action: "ignored", reason: "not_addressed" });
  let payload: SlackThreadEvent;
  try {
    payload = parsedEvent({
      teamId: body.team_id,
      channelId: event.channel,
      messageTs: event.ts,
      threadTs: event.thread_ts ?? event.ts,
      senderUserId: event.user,
      text: event.text,
      mention,
      ...(event.files ? { files: event.files } : {}),
    });
  } catch {
    return json({ error: "invalid_event" }, 400);
  }
  if (!admitted(payload, config))
    return json({ action: "ignored", reason: "not_allowed" });
  try {
    const author = await lookupSlackAuthor(
      payload.senderUserId,
      config.slackReactionToken,
      fetchImpl,
    );
    if (
      author.isBot &&
      (config.botUserIds.has(payload.senderUserId) ||
        !config.allowedBotSenderIds.has(payload.senderUserId))
    )
      return json({ action: "ignored", reason: "bot_author" });
    if (isExternalOrGuest(author, config.teamId))
      return json({ action: "ignored", reason: "external_or_guest_author" });
  } catch (error) {
    console.warn("relay_author", {
      messageKey: messageKey(payload),
      reason: error instanceof SlackAuthorLookupError
        ? error.code
        : "request_failed",
      durationMs: Date.now() - start,
    });
    return json({ error: "author_unavailable", retryable: true }, 503);
  }
  try {
    await acknowledgeSlackMessage(payload, config, fetchImpl);
  } catch (error) {
    console.warn("relay_reaction", {
      messageKey: messageKey(payload),
      reason: "reaction_failed",
      ...reactionErrorDetails(error),
    });
  }
  const remainingBudgetMs = ADMISSION_BUDGET_MS - (Date.now() - start);
  if (remainingBudgetMs <= 0) {
    console.warn("relay_admission", {
      messageKey: messageKey(payload),
      reason: "admission_timeout",
      durationMs: Date.now() - start,
    });
    return json({ error: "queue_unavailable", retryable: true }, 503);
  }
  try {
    const response = await fetchImpl(
      config.queueUrl + "/v2/publish/" + config.consumerUrl,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.queueToken}`,
          "content-type": "application/json",
          "Upstash-Deduplication-Id": digest(
            config.consumerUrl + ":" + messageKey(payload),
          ),
          "Upstash-Retries": "3",
          "Upstash-Timeout": "50s",
          "Upstash-Flow-Control-Key": digest(
            config.consumerUrl + ":" + threadKey(payload),
          ),
          "Upstash-Flow-Control-Value": "parallelism=1",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(
          Math.min(QUEUE_PUBLISH_BUDGET_MS, remainingBudgetMs),
        ),
      },
    );
    if (!response.ok) throw new Error("queue_publish_failed");
    const queued: unknown = await response.json();
    if (!record(queued) || typeof queued.messageId !== "string")
      throw new Error("invalid_queue_response");
    console.info("relay_admission", {
      messageKey: messageKey(payload),
      queueMessageId: queued.messageId,
      durationMs: Date.now() - start,
    });
    return json({ action: "accepted", queueMessageId: queued.messageId });
  } catch (error) {
    console.warn("relay_admission", {
      messageKey: messageKey(payload),
      reason: reason(error),
      durationMs: Date.now() - start,
    });
    return json({ error: "queue_unavailable", retryable: true }, 503);
  }
}
export async function consumeQueue(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  if (request.method !== "POST")
    return json({ error: "method_not_allowed" }, 405);
  let config: RelayConfig;
  try {
    config = loadRelayConfig(env);
  } catch {
    return json({ error: "relay_not_configured" }, 500);
  }
  let raw: string;
  try {
    raw = await readBody(request);
  } catch {
    return json({ error: "body_too_large" }, 413);
  }
  try {
    const valid = await new Receiver({
      currentSigningKey: config.queueCurrentSigningKey,
      nextSigningKey: config.queueNextSigningKey,
      devMode: false,
    }).verify({
      body: raw,
      signature: request.headers.get("upstash-signature") ?? "",
      url: config.consumerUrl,
    });
    if (!valid) return json({ error: "invalid_queue_signature" }, 401);
  } catch {
    return json({ error: "invalid_queue_signature" }, 401);
  }
  let event: SlackThreadEvent;
  try {
    event = parsedEvent(JSON.parse(raw));
  } catch {
    return json({ error: "invalid_event" }, 400);
  }
  if (!admitted(event, config))
    return json({ action: "ignored", reason: "policy_changed" });
  const start = Date.now(),
    deadline = AbortSignal.timeout(45000);
  const boundedFetch: typeof fetch = (input, init = {}) =>
    fetchImpl(input, {
      ...init,
      signal: init.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
    });
  try {
    const result = await routeSlackThreadEvent(
      event,
      {
        ...config,
        store: new UpstashThreadStore(
          config.kvRestApiUrl,
          config.kvRestApiToken,
          boundedFetch,
        ),
      },
      boundedFetch,
    );
    console.info("relay_dispatch", {
      ...result,
      messageKey: messageKey(event),
      durationMs: Date.now() - start,
    });
    return json(result);
  } catch (error) {
    const code = reason(error);
    console.warn("relay_dispatch", {
      messageKey: messageKey(event),
      reason: code,
      durationMs: Date.now() - start,
    });
    // Non-2xx leaves retry and exhausted-message retention to QStash. Even
    // ambiguous writes remain visible for reconciliation, never acknowledged away.
    return json({ error: code, retryable: true }, 503);
  }
}
