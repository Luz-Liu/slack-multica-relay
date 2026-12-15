import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acceptSlack } from "../src/http.js";
import {
  acceptSlackInteraction,
  bjDayFromTs,
  buildTerminalCardUpdate,
  consumePushpinTask,
  matchBotTaskInteraction,
  matchPushpinTask,
  pushpinTaskSetup,
} from "../src/pushpin-task.js";
import * as api from "../src/multica-api.js";
import { digest } from "../src/thread-router.js";

vi.mock("@upstash/qstash", () => ({
  Receiver: class {
    verify = vi.fn().mockResolvedValue(true);
  },
}));

const PROJECT = "11111111-1111-4111-8111-111111111111";
const AGENT = "22222222-2222-4222-8222-222222222222";

const base = {
  SLACK_SIGNING_SECRET: "test",
  SLACK_TEAM_ID: "T1",
  SLACK_TARGET_USER_IDS: "ULUZ",
  SLACK_ALLOWED_CHANNEL_IDS: "all",
  MULTICA_API_BASE_URL: "https://multica.test",
  MULTICA_API_TOKEN: "test",
  MULTICA_WORKSPACE_ID: "ws",
  MULTICA_PROJECT_ID: PROJECT,
  MULTICA_AGENT_ID: AGENT,
  SLACK_REACTION_TOKEN: "test",
  KV_REST_API_URL: "https://kv.test",
  KV_REST_API_TOKEN: "test",
  QSTASH_TOKEN: "test",
  QSTASH_CURRENT_SIGNING_KEY: "test",
  QSTASH_NEXT_SIGNING_KEY: "test",
  RELAY_CONSUMER_URL: "https://relay.test/api/queue/consume",
};

const minimalSetup = { ownerSlackUserId: "ULUZ", dmChannelId: "DDM1" };
const enabled = { ...base, PUSHPIN_TASK_SETUP: JSON.stringify(minimalSetup) };

function signed(event: unknown): Request {
  const body = JSON.stringify({ type: "event_callback", team_id: "T1", event });
  const ts = String(Math.floor(Date.now() / 1000));
  return new Request("https://relay.test/api/slack/events", {
    method: "POST",
    headers: {
      "x-slack-request-timestamp": ts,
      "x-slack-signature":
        "v0=" + createHmac("sha256", "test").update("v0:" + ts + ":" + body).digest("hex"),
    },
    body,
  });
}

function makeKvFetcher() {
  const values = new Map<string, string>();
  return vi.fn<typeof fetch>(async (input, init = {}) => {
    const url = String(input);
    if (url.includes("/v2/publish/")) return Response.json({ messageId: "m" });
    if (url === "https://kv.test") {
      const parts = JSON.parse(String(init.body)) as string[];
      if (parts[0] === "SET" && parts[3] === "NX") {
        if (values.has(parts[1]!)) return Response.json({ result: null });
        values.set(parts[1]!, parts[2]!);
        return Response.json({ result: "OK" });
      }
      if (parts[0] === "SET") {
        values.set(parts[1]!, parts[2]!);
        return Response.json({ result: "OK" });
      }
      if (parts[0] === "GET") return Response.json({ result: values.get(parts[1]!) ?? null });
      if (parts[0] === "EVAL") {
        values.delete(parts[3]!);
        return Response.json({ result: 1 });
      }
    }
    throw new Error("unexpected_endpoint " + url);
  });
}

const pushpinEvent = {
  type: "reaction_added",
  user: "ULUZ",
  reaction: "pushpin",
  item_user: "UOTHER",
  item: { type: "message", channel: "DPRIV1", ts: "1796800000.000100" },
  event_ts: "1796800100.000200",
};

describe("pushpinTaskSetup", () => {
  it("returns undefined when unset and defaults reaction to pushpin", () => {
    expect(pushpinTaskSetup(undefined)).toBeUndefined();
    expect(pushpinTaskSetup("   ")).toBeUndefined();
    expect(pushpinTaskSetup(JSON.stringify(minimalSetup))).toEqual({
      ownerSlackUserId: "ULUZ",
      dmChannelId: "DDM1",
      reaction: "pushpin",
    });
  });

  it("rejects partial assignee config or invalid IDs", () => {
    expect(() =>
      pushpinTaskSetup(JSON.stringify({ ...minimalSetup, assigneeType: "agent" })),
    ).toThrow("invalid_pushpin_task_setup");
    expect(() =>
      pushpinTaskSetup(JSON.stringify({ ownerSlackUserId: "bad", dmChannelId: "DDM1" })),
    ).toThrow("invalid_pushpin_task_setup");
  });
});

describe("matchPushpinTask & inbound routing", () => {
  it("matches owner pushpin across private channels/DMs and blocks other users/emojis/blocked channels", () => {
    const setup = pushpinTaskSetup(JSON.stringify(minimalSetup))!;
    const relay = {
      teamId: "T1",
      blockedChannelIds: new Set(["CBLOCKED"]),
      blockedSenderIds: new Set<string>(),
    };
    expect(matchPushpinTask("T1", pushpinEvent, relay, setup)).toEqual({
      channelId: "DPRIV1",
      messageTs: "1796800000.000100",
      user: "ULUZ",
      reaction: "pushpin",
      eventTs: "1796800100.000200",
      itemUser: "UOTHER",
    });
    expect(matchPushpinTask("T1", { ...pushpinEvent, user: "UOTHER" }, relay, setup)).toBeUndefined();
    expect(matchPushpinTask("T1", { ...pushpinEvent, reaction: "white_check_mark" }, relay, setup)).toBeUndefined();
    expect(
      matchPushpinTask(
        "T1",
        { ...pushpinEvent, item: { type: "message", channel: "CBLOCKED", ts: "1796800000.000100" } },
        relay,
        setup,
      ),
    ).toBeUndefined();
  });

  it("publishes to /api/pushpin-task/consume with deterministic dedup ID and falls through non-pushpin reactions", async () => {
    const fetchMock = makeKvFetcher();
    const res = await acceptSlack(signed(pushpinEvent), enabled, fetchMock);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      action: "pushpin_task_accepted",
      channelId: "DPRIV1",
      messageTs: "1796800000.000100",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain("/v2/publish/https://relay.test/api/pushpin-task/consume");
    const headers = init?.headers as Record<string, string>;
    expect(headers["Upstash-Deduplication-Id"]).toBe(
      digest("pushpin-task:DPRIV1:1796800000.000100:ULUZ:pushpin"),
    );

    // Non-pushpin reaction_added falls through cleanly to deploy-close (ignored when not configured)
    const otherRes = await acceptSlack(
      signed({ ...pushpinEvent, reaction: "white_check_mark" }),
      enabled,
      fetchMock,
    );
    expect(otherRes.status).toBe(200);
    expect(await otherRes.json()).toEqual({ action: "ignored" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("consumePushpinTask", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reuses one daily Multica inbox issue per UTC+8 day and deduplicates duplicate reaction deliveries", async () => {
    const fetchMock = makeKvFetcher();
    vi.spyOn(api, "findIssue").mockResolvedValue(undefined);
    vi.spyOn(api, "findComment").mockResolvedValue(undefined);
    vi.spyOn(api, "validateMappedIssue").mockResolvedValue(undefined);
    const createIssueSpy = vi.spyOn(api, "createIssue").mockResolvedValue({
      id: "issue-day-1",
      title: "Pushpin TODO Inbox",
    });
    const createCommentSpy = vi.spyOn(api, "createComment").mockResolvedValue({
      id: "comment-2",
      content: "ok",
    });
    vi.spyOn(api, "getSlackReplyContext").mockResolvedValue({
      type: "slack_reply_context",
      source: "agent_config",
      agentId: AGENT,
      capturedAt: "2026-12-10T02:00:00.000Z",
      status: "available",
      model: "gemini-4-neon",
      serviceTier: "default",
    });

    const req = (ev: unknown) =>
      new Request("https://relay.test/api/pushpin-task/consume", {
        method: "POST",
        headers: { "upstash-signature": "sig" },
        body: JSON.stringify({ kind: "pushpin", teamId: "T1", event: ev }),
      });

    // 1st pushpin creates today's inbox issue
    const r1 = await consumePushpinTask(req(pushpinEvent), enabled, fetchMock);
    expect(r1.status).toBe(200);
    const j1 = await r1.json();
    expect(j1.action).toBe("created");
    expect(j1.issueId).toBe("issue-day-1");
    expect(j1.date).toBe(bjDayFromTs(pushpinEvent.event_ts).date);
    expect(createIssueSpy).toHaveBeenCalledTimes(1);
    const [, issueTitle, issueDesc] = createIssueSpy.mock.calls[0]!;
    expect(issueTitle).toContain(`Pushpin TODO Inbox · ${j1.date}`);
    expect(issueDesc).toContain("[pushpin-task:v1]");
    expect(issueDesc).toContain("--channel DPRIV1 --ts 1796800000.000100");
    expect(issueDesc).toContain("--dm-channel DDM1 --notify-dm");

    // Duplicate delivery of the exact same pushpin (e.g. dual bot_events + user_events) is ignored
    const rDup = await consumePushpinTask(req(pushpinEvent), enabled, fetchMock);
    expect(rDup.status).toBe(200);
    expect((await rDup.json()).action).toBe("duplicate");
    expect(createCommentSpy).not.toHaveBeenCalled();

    // 2nd distinct pushpin on the same UTC+8 day appends a comment to the same daily inbox issue
    const secondEvent = {
      ...pushpinEvent,
      item: { type: "message", channel: "CPUB2", ts: "1796800500.000300" },
      event_ts: "1796800600.000400",
    };
    const r2 = await consumePushpinTask(req(secondEvent), enabled, fetchMock);
    expect(r2.status).toBe(200);
    const j2 = await r2.json();
    expect(j2.action).toBe("comment_persisted");
    expect(j2.issueId).toBe("issue-day-1");
    expect(createCommentSpy).toHaveBeenCalledTimes(1);
    expect(createCommentSpy.mock.calls[0]![2]).toContain("--channel CPUB2 --ts 1796800500.000300");
  });

  it("consumes queued bot_task_action and appends [bot-task-action:v1] to the daily inbox issue", async () => {
    const fetchMock = makeKvFetcher();
    vi.spyOn(api, "findIssue").mockResolvedValue(undefined);
    vi.spyOn(api, "findComment").mockResolvedValue(undefined);
    vi.spyOn(api, "validateMappedIssue").mockResolvedValue(undefined);
    const createIssueSpy = vi.spyOn(api, "createIssue").mockResolvedValue({
      id: "issue-day-btn",
      title: "Pushpin TODO Inbox",
    });
    const createCommentSpy = vi.spyOn(api, "createComment").mockResolvedValue({
      id: "comment-btn",
      content: "ok",
    });
    vi.spyOn(api, "getSlackReplyContext").mockResolvedValue({
      type: "slack_reply_context",
      source: "agent_config",
      agentId: AGENT,
      capturedAt: "2026-12-15T06:00:00.000Z",
      status: "available",
      model: "gemini-4-neon",
      serviceTier: "default",
    });

    const body = {
      kind: "bot_task_action",
      teamId: "T1",
      action: "done",
      taskId: "T-008",
      userId: "ULUZ",
      channelId: "DDM1",
      messageTs: "1797315000.000100",
      actionTs: "1797315100.000200",
    };
    const mkReq = (b: unknown) =>
      new Request("https://relay.test/api/pushpin-task/consume", {
        method: "POST",
        headers: { "upstash-signature": "sig" },
        body: JSON.stringify(b),
      });

    const r1 = await consumePushpinTask(mkReq(body), enabled, fetchMock);
    expect(r1.status).toBe(200);
    const j1 = await r1.json();
    expect(j1.action).toBe("created");
    expect(createIssueSpy).toHaveBeenCalledTimes(1);
    const [, , desc] = createIssueSpy.mock.calls[0]!;
    expect(desc).toContain("[bot-task-action:v1]");
    expect(desc).toContain("/Users/luz/.local/bin/bot-tasks done T-008");

    // Duplicate delivery is ignored
    const rDup = await consumePushpinTask(mkReq(body), enabled, fetchMock);
    expect(rDup.status).toBe(200);
    expect((await rDup.json()).action).toBe("duplicate");
    expect(createCommentSpy).not.toHaveBeenCalled();

    // Non-owner queued action is ignored
    const rBad = await consumePushpinTask(mkReq({ ...body, userId: "UOTHER" }), enabled, fetchMock);
    expect(rBad.status).toBe(200);
    expect((await rBad.json()).action).toBe("ignored");
  });
});

function signedInteraction(payload: unknown, secret = "test"): Request {
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  const ts = String(Math.floor(Date.now() / 1000));
  return new Request("https://relay.test/api/slack/interactions", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": ts,
      "x-slack-signature":
        "v0=" + createHmac("sha256", secret).update("v0:" + ts + ":" + body).digest("hex"),
    },
    body,
  });
}

const sampleInteractionPayload = {
  type: "block_actions",
  team: { id: "T1" },
  user: { id: "ULUZ", team_id: "T1" },
  channel: { id: "DDM1" },
  response_url: "https://hooks.slack.com/actions/T1/12345/abcdef",
  message: {
    ts: "1797315000.000100",
    text: "📌 *T-008*｜[GRM-2920] 屏蔽创建入口\n来源：#grooming-dev · <https://slack.test/p1|原消息>",
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: "📌 *T-008*｜[GRM-2920] 屏蔽创建入口\n来源：#grooming-dev · <https://slack.test/p1|原消息>",
        },
      },
      {
        type: "actions",
        block_id: "bot_task_actions_T-008",
        elements: [
          { type: "button", action_id: "bot_task_done", value: "T-008" },
          { type: "button", action_id: "bot_task_cancel", value: "T-008" },
        ],
      },
    ],
  },
  actions: [
    {
      action_id: "bot_task_done",
      value: "T-008",
      action_ts: "1797315100.000200",
    },
  ],
};

describe("acceptSlackInteraction (bot-task forward-only buttons)", () => {
  it("rejects invalid Slack signatures with 401", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const res = await acceptSlackInteraction(
      signedInteraction(sampleInteractionPayload, "wrong-secret"),
      enabled,
      fetchMock,
    );
    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("ignores non-owner clicks, wrong channels, unknown actions, and invalid task IDs", async () => {
    const setup = pushpinTaskSetup(JSON.stringify(minimalSetup))!;
    const relay = { teamId: "T1", blockedChannelIds: new Set<string>(), blockedSenderIds: new Set<string>() };
    expect(matchBotTaskInteraction({ ...sampleInteractionPayload, user: { id: "UOTHER" } }, relay, setup)).toBeUndefined();
    expect(matchBotTaskInteraction({ ...sampleInteractionPayload, channel: { id: "COTHER" } }, relay, setup)).toBeUndefined();
    expect(
      matchBotTaskInteraction(
        { ...sampleInteractionPayload, actions: [{ action_id: "unknown", value: "T-008", action_ts: "1.2" }] },
        relay,
        setup,
      ),
    ).toBeUndefined();
    expect(
      matchBotTaskInteraction(
        { ...sampleInteractionPayload, actions: [{ action_id: "bot_task_done", value: "bad-id", action_ts: "1.2" }] },
        relay,
        setup,
      ),
    ).toBeUndefined();
  });

  it("enqueues to /api/pushpin-task/consume and replaces card in-place clearing buttons (done & cancel)", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes("/v2/publish/")) return Response.json({ messageId: "m1" });
      if (url === "https://hooks.slack.com/actions/T1/12345/abcdef") return new Response("ok", { status: 200 });
      throw new Error("unexpected_url " + url);
    });

    const res = await acceptSlackInteraction(signedInteraction(sampleInteractionPayload), enabled, fetchMock);
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const [qUrl, qInit] = fetchMock.mock.calls[0]!;
    expect(String(qUrl)).toContain("/v2/publish/https://relay.test/api/pushpin-task/consume");
    const qHeaders = qInit?.headers as Record<string, string>;
    expect(qHeaders["Upstash-Deduplication-Id"]).toBe(digest("bot-task-action:T-008:done:1797315000.000100"));
    expect(JSON.parse(String(qInit?.body))).toMatchObject({
      kind: "bot_task_action",
      action: "done",
      taskId: "T-008",
      userId: "ULUZ",
      channelId: "DDM1",
    });

    const [rUrl, rInit] = fetchMock.mock.calls[1]!;
    expect(String(rUrl)).toBe("https://hooks.slack.com/actions/T1/12345/abcdef");
    const cardBody = JSON.parse(String(rInit?.body));
    expect(cardBody.replace_original).toBe(true);
    expect(cardBody.blocks).toHaveLength(1);
    expect(cardBody.blocks[0].type).toBe("section");
    expect(cardBody.blocks[0].text.text).toContain("✅ *T-008*（已完成）｜[GRM-2920] 屏蔽创建入口");

    // Verify cancel card transform too
    const cancelCard = buildTerminalCardUpdate({
      action: "cancel",
      taskId: "T-008",
      userId: "ULUZ",
      channelId: "DDM1",
      messageTs: "1797315000.000100",
      actionTs: "1797315100.000200",
      message: sampleInteractionPayload.message,
    });
    expect(cancelCard.blocks).toHaveLength(1);
    expect((cancelCard.blocks[0]!.text as { text: string }).text).toContain("⚪ *T-008*（已取消）｜[GRM-2920] 屏蔽创建入口");
  });

  it("blocks SSRF response_url outside hooks.slack.com and skips card update on QStash 503", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes("/v2/publish/")) return Response.json({ messageId: "m1" });
      throw new Error("should_not_fetch " + url);
    });
    const ssrfRes = await acceptSlackInteraction(
      signedInteraction({ ...sampleInteractionPayload, response_url: "https://evil.example/hook" }),
      enabled,
      fetchMock,
    );
    expect(ssrfRes.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const failQueue = vi.fn<typeof fetch>(async () => new Response("err", { status: 500 }));
    const errRes = await acceptSlackInteraction(signedInteraction(sampleInteractionPayload), enabled, failQueue);
    expect(errRes.status).toBe(503);
    expect(failQueue).toHaveBeenCalledTimes(1);
  });
});
