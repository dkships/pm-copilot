import { errorBody, request, sleep } from "./http.js";

const BASE_URL = "https://api.helpscout.net";
const TOKEN_PATH = "/v2/oauth2/token";
const MAILBOXES_PATH = "/v2/mailboxes";
// The v2 list endpoint is removed on 2027-03-01:
// https://developer.helpscout.com/mailbox-api/endpoints/conversations/list-v3/
const CONVERSATIONS_PATH = "/v3/conversations";
// Every status except spam, which isn't customer signal.
const CONVERSATION_STATUSES = "active,pending,closed";

// Rate limit: 200 req/min. We stay under 170 to be safe.
const RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 170;
const PAGE_DELAY_MS = 250;
const REQUEST_TIMEOUT_MS = 45_000;
const RETRY_BACKOFF_MS = 15_000;
// A retry wait beyond one rate-limit window means something is off; fail
// fast rather than hang the tool call.
const MAX_RETRY_WAIT_MS = RATE_LIMIT_WINDOW_MS;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;

// A token can expire between the cache check and the call, so one 401 earns a
// fresh token. A second means the credentials are bad.
type AuthAttempt = "first" | "reauthenticated";

interface TokenState {
  accessToken: string;
  expiresAt: number;
}

interface PageInfo {
  totalElements: number;
  totalPages: number;
  number: number;
  size: number;
}

interface ConversationsPage {
  _embedded?: { conversations?: ConversationSummary[] };
  _links?: { next?: { href: string } };
}

interface ConversationSummary {
  id: number;
  number: number;
  subject: string;
  status: string;
  state: string;
  mailboxId: number;
  createdAt: string;
  closedAt: string | null;
  tags: Array<{ id: number; tag: string }>;
  primaryCustomer: { email: string };
  preview: string;
  // Total thread count from the list API — all thread types (customer
  // messages, agent replies, notes), not just customer back-and-forth.
  threads?: number;
}

export type Conversation = ConversationSummary;

export interface Mailbox {
  id: number;
  name: string;
}

export interface FetchOptions {
  timeframeDays: number;
  mailboxId?: string;
}

export class HelpScoutClient {
  private appId: string;
  private appSecret: string;
  private token: TokenState | null = null;
  private requestTimestamps: number[] = [];
  private mailboxesCache: Mailbox[] | null = null;

  constructor(appId: string, appSecret: string) {
    this.appId = appId;
    this.appSecret = appSecret;
  }

  private async authenticate(): Promise<string> {
    // Return cached token if still valid (with 60s buffer)
    if (this.token && Date.now() < this.token.expiresAt - 60_000) {
      return this.token.accessToken;
    }

    const res = await request(
      `${BASE_URL}${TOKEN_PATH}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "client_credentials",
          client_id: this.appId,
          client_secret: this.appSecret,
        }),
      },
      this.requestPolicy(TOKEN_PATH)
    );

    if (!res.ok) {
      const text = await errorBody(res);
      if (res.status === HTTP_UNAUTHORIZED || res.status === HTTP_FORBIDDEN) {
        throw new Error(
          `HelpScout auth failed (${res.status}): Check HELPSCOUT_APP_ID and HELPSCOUT_APP_SECRET in .env. ${text}`
        );
      }
      throw new Error(`HelpScout auth failed (${res.status}): ${text}`);
    }

    const data = (await res.json()) as {
      access_token: string;
      expires_in: number;
    };

    this.token = {
      accessToken: data.access_token,
      expiresAt: Date.now() + data.expires_in * 1000,
    };

    return this.token.accessToken;
  }

  private async rateLimit(): Promise<void> {
    const now = Date.now();
    // Prune timestamps outside the current window
    this.requestTimestamps = this.requestTimestamps.filter(
      (t) => now - t < RATE_LIMIT_WINDOW_MS
    );

    if (this.requestTimestamps.length >= MAX_REQUESTS_PER_WINDOW) {
      const oldestInWindow = this.requestTimestamps[0] ?? now;
      const waitMs = RATE_LIMIT_WINDOW_MS - (now - oldestInWindow) + 100;
      await sleep(waitMs);
    }

    this.requestTimestamps.push(Date.now());
  }

  private requestPolicy(path: string) {
    return {
      service: "HelpScout",
      path,
      timeoutMs: REQUEST_TIMEOUT_MS,
      rateLimitBackoffMs: RETRY_BACKOFF_MS,
      maxRetryWaitMs: MAX_RETRY_WAIT_MS,
    };
  }

  private async apiGet<T>(
    path: string,
    params: Record<string, string>,
    auth: AuthAttempt = "first"
  ): Promise<T> {
    const token = await this.authenticate();
    const res = await request(
      `${BASE_URL}${path}?${new URLSearchParams(params)}`,
      { headers: { Authorization: `Bearer ${token}` } },
      { ...this.requestPolicy(path), beforeAttempt: () => this.rateLimit() }
    );

    if (res.status === HTTP_UNAUTHORIZED || res.status === HTTP_FORBIDDEN) {
      // Token may have expired — clear the cache and retry once with a fresh one
      this.token = null;
      if (res.status === HTTP_UNAUTHORIZED && auth === "first") {
        return this.apiGet(path, params, "reauthenticated");
      }
      const text = await errorBody(res);
      // The token endpoint accepted the app's credentials moments ago, so a
      // 403 here is about the account, not the keys: rotating the secret
      // won't help.
      const hint =
        res.status === HTTP_FORBIDDEN
          ? " HelpScout issued a token but rejected it, which usually means the user who " +
            "owns this OAuth app was deactivated or lost access to the account. Create a new " +
            "app from an active user's profile (My Apps) and update HELPSCOUT_APP_ID and " +
            "HELPSCOUT_APP_SECRET."
          : "";
      throw new Error(
        `HelpScout auth expired or invalid (${res.status}): ${text}.${hint}`
      );
    }

    if (!res.ok) {
      const text = await errorBody(res);
      throw new Error(`HelpScout API error (${res.status}) on ${path}: ${text}`);
    }

    return (await res.json()) as T;
  }

  private async fetchConversationsPage(
    params: Record<string, string>
  ): Promise<{ conversations: ConversationSummary[]; nextCursor: string | null }> {
    const page = await this.apiGet<ConversationsPage>(CONVERSATIONS_PATH, params);

    // A 200 with neither key is an error body; treating it as an empty page
    // would end paging early and pass off a partial list as complete.
    if (!page._embedded && !page._links) {
      throw new Error("HelpScout returned a malformed conversation list");
    }

    // Keep only the cursor from the next link, so the token is never sent to
    // a host named in a response.
    const next = page._links?.next?.href;
    // A raw "+" would be read as a space and corrupt a base64 cursor.
    const nextCursor = next
      ? new URL(next.replace(/\+/g, "%2B"), BASE_URL).searchParams.get("cursor")
      : null;
    if (next && !nextCursor) {
      throw new Error("HelpScout returned a next page without a cursor; stopped paging");
    }
    return { conversations: page._embedded?.conversations ?? [], nextCursor };
  }

  /**
   * List all mailboxes (id + name) so callers can resolve a human-readable
   * mailbox name to its numeric ID. Cached for the process lifetime —
   * mailboxes rarely change. Paginated (HelpScout returns 50 per page).
   */
  async fetchMailboxes(): Promise<Mailbox[]> {
    if (this.mailboxesCache) return this.mailboxesCache;

    const fetchPage = (page: number) =>
      this.apiGet<{
        _embedded?: { mailboxes: Array<{ id: number; name: string }> };
        page: PageInfo;
      }>(MAILBOXES_PATH, { page: String(page) });

    const mailboxes: Mailbox[] = [];
    const first = await fetchPage(1);
    for (const m of first._embedded?.mailboxes ?? []) {
      mailboxes.push({ id: m.id, name: m.name });
    }

    const totalPages = first.page?.totalPages ?? 1;
    for (let page = 2; page <= totalPages; page++) {
      await sleep(PAGE_DELAY_MS);
      const next = await fetchPage(page);
      for (const m of next._embedded?.mailboxes ?? []) {
        mailboxes.push({ id: m.id, name: m.name });
      }
    }

    this.mailboxesCache = mailboxes;
    return mailboxes;
  }

  async fetchConversations(options: FetchOptions): Promise<Conversation[]> {
    const since = new Date();
    since.setDate(since.getDate() - options.timeframeDays);
    const params: Record<string, string> = {
      status: CONVERSATION_STATUSES,
      // The documented format has no milliseconds.
      createdSince: since.toISOString().replace(/\.\d+Z$/, "Z"),
      ...(options.mailboxId ? { inboxId: options.mailboxId } : {}),
    };

    // v3 pages by cursor and reports no total, so pages come one at a time.
    const allConversations: ConversationSummary[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    do {
      const page = await this.fetchConversationsPage(cursor ? { ...params, cursor } : params);
      allConversations.push(...page.conversations);

      cursor = page.nextCursor;
      if (cursor && seenCursors.has(cursor)) {
        throw new Error("HelpScout repeated a page cursor; stopped paging");
      }
      if (cursor) {
        seenCursors.add(cursor);
      }
    } while (cursor);

    // Thread bodies are never fetched — excluded by design (avoids N+1 API
    // calls and keeps raw message content out of the pipeline). The list
    // API's `threads` count field is all downstream scoring needs.
    return allConversations;
  }
}

export interface HelpScoutConfig {
  appId: string;
  appSecret: string;
}

/**
 * HelpScout is optional. Both variables set configures it; neither set leaves
 * it off. One without the other is a mistake worth reporting, and the error
 * names the missing variable without echoing the one that is present.
 */
export function parseHelpScoutConfig(): HelpScoutConfig | null {
  const appId = process.env.HELPSCOUT_APP_ID?.trim();
  const appSecret = process.env.HELPSCOUT_APP_SECRET?.trim();

  if (appId && appSecret) {
    return { appId, appSecret };
  }
  if (!appId && !appSecret) {
    return null;
  }

  const missing = appId ? "HELPSCOUT_APP_SECRET" : "HELPSCOUT_APP_ID";
  throw new Error(
    `${missing} is missing; set both HELPSCOUT_APP_ID and HELPSCOUT_APP_SECRET, or neither.`
  );
}
