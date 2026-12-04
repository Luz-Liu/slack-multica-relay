const SLACK_USERS_INFO_URL = "https://slack.com/api/users.info";
export const SLACK_AUTHOR_LOOKUP_BUDGET_MS = 700;

export interface SlackAuthor {
  id: string;
  isBot: boolean;
  teamId?: string;
  isRestricted?: boolean;
  isUltraRestricted?: boolean;
  isStranger?: boolean;
  deleted?: boolean;
}

/**
 * Reject external Slack Connect users, workspace guests, and deleted users.
 * Missing team_id is treated as external so admission ignores instead of 503-retrying.
 */
export function isExternalOrGuest(
  author: SlackAuthor,
  expectedTeamId: string,
): boolean {
  return (
    author.deleted === true ||
    !author.teamId ||
    author.teamId !== expectedTeamId ||
    author.isRestricted === true ||
    author.isUltraRestricted === true ||
    author.isStranger === true
  );
}

export class SlackAuthorLookupError extends Error {
  constructor(readonly code: "request_failed" | "http_error" | "invalid_response") {
    super(code);
    this.name = "SlackAuthorLookupError";
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * Resolve the event author through Slack's user object. Source metadata such
 * as bot_id/app_id is intentionally not considered: only user.is_bot is the
 * author classification used by admission.
 */
export async function lookupSlackAuthor(
  userId: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SlackAuthor> {
  const url = `${SLACK_USERS_INFO_URL}?user=${encodeURIComponent(userId)}`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(SLACK_AUTHOR_LOOKUP_BUDGET_MS),
    });
  } catch {
    throw new SlackAuthorLookupError("request_failed");
  }
  if (!response || response.ok !== true)
    throw new SlackAuthorLookupError("http_error");

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new SlackAuthorLookupError("invalid_response");
  }
  if (!record(body) || body.ok !== true || !record(body.user))
    throw new SlackAuthorLookupError("invalid_response");
  if (body.user.id !== userId || typeof body.user.is_bot !== "boolean")
    throw new SlackAuthorLookupError("invalid_response");
  const author: SlackAuthor = { id: userId, isBot: body.user.is_bot };
  if (typeof body.user.team_id === "string" && body.user.team_id)
    author.teamId = body.user.team_id;
  if (typeof body.user.is_restricted === "boolean")
    author.isRestricted = body.user.is_restricted;
  if (typeof body.user.is_ultra_restricted === "boolean")
    author.isUltraRestricted = body.user.is_ultra_restricted;
  if (typeof body.user.is_stranger === "boolean")
    author.isStranger = body.user.is_stranger;
  if (typeof body.user.deleted === "boolean")
    author.deleted = body.user.deleted;
  return author;
}
