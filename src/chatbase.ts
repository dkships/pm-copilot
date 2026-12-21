/**
 * Chatbase client — AI support agent conversations, the deflection signal.
 *
 * Uses the v1 `/get-conversations` endpoint rather than v2 `/conversations/export`.
 * v1 filters server-side by date (matching this server's `timeframe_days`) and
 * paginates with page/size; v2 has no date filter, caps at 20 per page, and only
 * paginates by opaque cursor. v1 also returns `min_score`, which v2's per-message
 * `feedback` field does not replace in practice — thumbs feedback is almost never
 * populated on real widget traffic.
 *
 * Both API versions need a Chatbase Standard plan or higher.
 */

import { assertHeaderSafe, errorBody, request } from "./http.js";

const PAGE_SIZE = 50;
const REQUEST_TIMEOUT_MS = 30_000;
// Backstop against an endpoint that never reports a short page. 200 pages at
// PAGE_SIZE is far beyond any real 90-day window.
const MAX_PAGES = 200;
// Chatbase's rate window is 10 seconds; a longer ask fails fast rather than
// hanging the tool call.
const MAX_RETRY_WAIT_MS = 30_000;
const DAY_MS = 86_400_000;
// Fallback backoff when a 429 has no Retry-After: 2s, 4s, 8s. The three
// together must outlast the 10s rate window or every retry lands in it.
const RETRY_BACKOFF_MS = 2_000;

const API_BASE = "https://www.chatbase.co/api/v1";

/**
 * Source types the v1 `filteredSources` query parameter accepts, per the
 * Chatbase docs. Hard-coded — the API has no endpoint to enumerate them.
 */
export const CHATBASE_CONVERSATION_SOURCES = [
  "API",
  "Chatbase site",
  "Instagram",
  "Messenger",
  "Slack",
  "Unspecified",
  "WhatsApp",
  "Widget or Iframe",
] as const;

/**
 * Normalize a user-supplied source filter: split on commas, trim each token,
 * and canonicalize casing against CHATBASE_CONVERSATION_SOURCES ("whatsapp" →
 * "WhatsApp"). Tokens the list does not cover — "Playground", "unknown", typos —
 * are kept as typed, since the API may accept values the list has not caught up
 * with, and reported back so the caller can warn instead of letting a wrong
 * value silently match zero conversations.
 */
export function normalizeSourceFilter(filter: string): {
  filter: string;
  unknown: string[];
} {
  const canonical = new Map(
    CHATBASE_CONVERSATION_SOURCES.map((s) => [s.toLowerCase(), s] as const)
  );
  const unknown: string[] = [];
  const normalized = filter
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .map((t) => {
      const match = canonical.get(t.toLowerCase());
      if (match) return match;
      unknown.push(t);
      return t;
    });
  return { filter: normalized.join(","), unknown };
}

export interface AgentConfig {
  name: string;
  agentId: string;
}

export interface ChatbaseMessage {
  id?: string;
  /** "user" or "assistant" — structured attribution, so no heuristics needed. */
  role: string;
  type?: string;
  content: string;
  createdAt?: string;
}

export interface ChatbaseConversation {
  id: string;
  /** "Widget or Iframe", "API", "WhatsApp", "Playground", … */
  source?: string | null;
  /**
   * Lowest answer confidence across the conversation, 0–1. Chatbase does not
   * document what this measures; treated here as "the agent was unsure somewhere
   * in this conversation" and surfaced as evidence, never folded into scoring.
   */
  min_score?: number | null;
  created_at: string;
  last_message_at?: string | null;
  messages?: ChatbaseMessage[];
}

interface ConversationsResponse {
  data: ChatbaseConversation[];
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export class ChatbaseClient {
  private apiKey: string;
  private agent: AgentConfig;

  constructor(apiKey: string, agent: AgentConfig) {
    this.apiKey = apiKey;
    this.agent = agent;
  }

  get agentName(): string {
    return this.agent.name;
  }

  get agentId(): string {
    return this.agent.agentId;
  }

  private async apiGet<T>(path: string, params: Record<string, string>): Promise<T> {
    const url = new URL(`${API_BASE}${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

    // 100 requests per 10-second window, per key and IP.
    const res = await request(
      url.toString(),
      { headers: { Authorization: `Bearer ${this.apiKey}`, Accept: "application/json" } },
      {
        service: `Chatbase agent "${this.agent.name}"`,
        path,
        timeoutMs: REQUEST_TIMEOUT_MS,
        rateLimitBackoffMs: RETRY_BACKOFF_MS,
        maxRetryWaitMs: MAX_RETRY_WAIT_MS,
      }
    );

    if (res.status === 401) {
      throw new Error(
        `Chatbase auth failed (401) for agent "${this.agent.name}": ` +
          "check CHATBASE_API_KEY in .env."
      );
    }

    if (res.status === 403) {
      throw new Error(
        `Chatbase rejected the request (403) for agent "${this.agent.name}": ` +
          "API access needs a Chatbase Standard plan or higher."
      );
    }

    if (res.status === 404) {
      throw new Error(
        `Chatbase agent "${this.agent.name}" (${this.agent.agentId}) not found (404): ` +
          "check the agent id, and that the API key belongs to the same account."
      );
    }

    if (!res.ok) {
      throw new Error(
        `Chatbase API error (${res.status}) for agent "${this.agent.name}" on ${path}: ${await errorBody(res)}`
      );
    }

    return (await res.json()) as T;
  }

  /**
   * Fetch conversations in the timeframe. The API filters by whole UTC days,
   * so the request asks for a day either side and results are trimmed here
   * to the exact window the other sources use. Undated conversations are
   * kept — the server already placed them in range.
   * `filteredSources` is a comma-separated list of source types (see
   * CHATBASE_CONVERSATION_SOURCES), also applied server-side.
   */
  async fetchConversations(
    timeframeDays: number,
    filteredSources?: string
  ): Promise<ChatbaseConversation[]> {
    const now = Date.now();
    const start = new Date(now - timeframeDays * DAY_MS);
    // endDate may be exclusive; tomorrow's date keeps today's chats either way.
    const end = new Date(now + DAY_MS);

    // Keyed by id: a chat that arrives mid-fetch shifts the pages, and the
    // same conversation then comes back twice.
    const byId = new Map<string, ChatbaseConversation>();
    for (let page = 1; ; page++) {
      if (page > MAX_PAGES) {
        throw new Error(
          `Chatbase agent "${this.agent.name}" has more than ${MAX_PAGES * PAGE_SIZE} chats in this window; ` +
            "use a shorter timeframe_days."
        );
      }
      const body = await this.apiGet<ConversationsResponse | ChatbaseConversation[]>(
        "/get-conversations",
        {
          chatbotId: this.agent.agentId,
          startDate: isoDate(start),
          endDate: isoDate(end),
          page: String(page),
          size: String(PAGE_SIZE),
          ...(filteredSources ? { filteredSources } : {}),
        }
      );

      const batch = Array.isArray(body) ? body : body.data;
      // A 200 with no list is an error body, not an agent without chats.
      if (!Array.isArray(batch)) {
        throw new Error(
          `Chatbase returned a malformed page for agent "${this.agent.name}" (page ${page})`
        );
      }
      for (const conversation of batch) {
        byId.set(conversation.id, conversation);
      }
      if (batch.length < PAGE_SIZE) {
        break;
      }
    }

    return [...byId.values()].filter((c) => {
      const createdMs = new Date(c.created_at).getTime();
      return !Number.isFinite(createdMs) || createdMs >= start.getTime();
    });
  }
}

/** The account-wide API key, or undefined when Chatbase isn't configured. */
export function parseChatbaseKey(): string | undefined {
  const key = process.env.CHATBASE_API_KEY?.trim() || undefined;
  if (key) {
    assertHeaderSafe(key, "CHATBASE_API_KEY");
  }
  return key;
}

/**
 * Parse agent configs from the environment.
 * Multi-agent: CHATBASE_AGENTS="portal-a|abc123,portal-b|def456"
 * Single agent: CHATBASE_AGENT_ID (+ optional CHATBASE_AGENT_NAME)
 * Both need CHATBASE_API_KEY, which is account-wide.
 */
export function parseAgentConfigs(): AgentConfig[] {
  const agents = process.env.CHATBASE_AGENTS;
  if (agents) {
    const parsed = agents
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
      .map((entry, index) => {
        const parts = entry.split("|");
        const name = parts[0]?.trim();
        const agentId = parts[1]?.trim();
        if (!name || !agentId) {
          // Don't echo the entry: a mis-pasted API key would land in tool
          // descriptions and list_sources.
          throw new Error(
            `Invalid CHATBASE_AGENTS format in entry ${index + 1}. ` +
              'Expected "name|agentId" per entry.'
          );
        }
        return { name, agentId };
      });
    // The same agent listed twice would count its chats twice.
    return parsed.filter(
      (agent, index) => parsed.findIndex((a) => a.agentId === agent.agentId) === index
    );
  }

  const agentId = process.env.CHATBASE_AGENT_ID?.trim();
  const name = process.env.CHATBASE_AGENT_NAME?.trim() || "default";
  if (agentId) return [{ name, agentId }];

  return [];
}
