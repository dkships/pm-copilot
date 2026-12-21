/**
 * Format layer — shapes raw API objects into the scrubbed, analysis-ready
 * structures that leave the server. PII scrubbing happens here, before any
 * text enters analysis or a tool response.
 *
 * Everything in this module is pure: no clients, no env, no module state.
 */

import type { Conversation } from "./helpscout.js";
import type { FeatureRequest } from "./productlift.js";
import type { ChatbaseConversation } from "./chatbase.js";
import type {
  AnalysisResult,
  DetailLevel,
  SignalType,
  ThemeDataPoint,
  ThemeMatch,
  FormattedConversation,
  FormattedFeatureRequest,
  FormattedDeflectedConversation,
} from "./feedback-analyzer.js";
import { scrubPii, scrubPiiArray } from "./pii-scrubber.js";

// ── Formatting (PII scrubbing happens here) ──

const ADMIN_ROLE = "admin";
const QUOTE_MAX_CHARS = 200;
const ELLIPSIS = "...";

/** Shorten text that has already been scrubbed; cutting first could split PII. */
function truncateText(text: string): string {
  if (text.length <= QUOTE_MAX_CHARS) {
    return text;
  }
  return text.slice(0, QUOTE_MAX_CHARS - ELLIPSIS.length) + ELLIPSIS;
}

/** Embedded newlines would let customer text add headings to a markdown plan. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Scrub short text such as a title or label, adding what was found to the sink. */
function scrubLine(text: string | null | undefined, piiSink: Set<string>): string {
  const { text: scrubbed, piiCategoriesFound } = scrubPii(text ?? "");
  for (const category of piiCategoriesFound) {
    piiSink.add(category);
  }
  return oneLine(scrubbed);
}

// PII categories found while formatting are collected into an explicit
// per-request sink (never a module global — concurrent tool calls interleave).
export function formatConversation(
  conv: Conversation,
  piiSink: Set<string>
): FormattedConversation {
  // Thread bodies are excluded by design — subject + preview carry the customer voice
  const rawMessages = [conv.preview].filter(Boolean);
  const { texts: customerMessages, piiCategoriesFound } = scrubPiiArray(rawMessages);
  const previewScrub = scrubPii(conv.preview ?? "");
  for (const cat of [...piiCategoriesFound, ...previewScrub.piiCategoriesFound]) {
    piiSink.add(cat);
  }
  return {
    id: conv.id,
    number: conv.number,
    subject: scrubLine(conv.subject, piiSink),
    status: conv.status,
    createdAt: conv.createdAt,
    closedAt: conv.closedAt,
    customerEmail: "[REDACTED]",
    tags: conv.tags?.map((t) => t.tag) ?? [],
    preview: previewScrub.text,
    customerMessages,
    threadCount: conv.threads ?? 0,
  };
}

export function formatFeatureRequest(
  req: FeatureRequest,
  piiSink: Set<string>
): FormattedFeatureRequest {
  // ProductLift fields can arrive null (deleted authors, empty descriptions);
  // guard them the way formatConversation guards HelpScout's.
  const descScrub = scrubPii(req.description ?? "");
  // The URL slug is built from the title, so it can carry the same PII.
  const urlScrub = scrubPii(req.url ?? "");
  for (const cat of [
    ...descScrub.piiCategoriesFound,
    ...urlScrub.piiCategoriesFound,
  ]) {
    piiSink.add(cat);
  }
  return {
    id: req.id,
    title: scrubLine(req.title, piiSink),
    description: descScrub.text,
    status: req.status?.name ? scrubLine(req.status.name, piiSink) : null,
    category: req.category?.name ? scrubLine(req.category.name, piiSink) : null,
    votes_count: req.votes_count ?? 0,
    comments_count: req.comments_count ?? 0,
    portal: req.portal,
    url: req.url === undefined ? undefined : urlScrub.text,
    created_at: req.created_at,
    updated_at: req.updated_at,
    // Staff replies are not customer voice and can describe internal process.
    comments: (req.comments ?? []).filter((c) => c.author?.role !== ADMIN_ROLE).map((c) => {
      const commentScrub = scrubPii(c.comment ?? "");
      for (const cat of commentScrub.piiCategoriesFound) piiSink.add(cat);
      // Commenter names are deliberately dropped — only the role leaves the
      // server, consistent with the voter-identity exclusion.
      return {
        role: c.author?.role ?? "unknown",
        comment: commentScrub.text,
        created_at: c.created_at,
      };
    }),
  };
}

/**
 * Chat widgets take unbounded free text, so this is the widest PII surface of
 * the three sources. Deliberately excluded and never returned:
 *   - assistant turns (the bot's own words are not customer voice)
 *   - `country` (per-conversation geo adds no PM value and narrows identity)
 *   - `form_submission` (captured lead names, emails and phone numbers)
 *   - `userId` / any end-user identifier
 * What remains is customer turns, scrubbed, plus the confidence score.
 */
export function formatDeflectedConversation(
  conv: ChatbaseConversation,
  agentName: string,
  piiSink: Set<string>
): FormattedDeflectedConversation {
  const rawCustomerTurns = (conv.messages ?? [])
    .filter((m) => m.role === "user")
    .map((m) => m.content ?? "")
    .filter((t) => t.trim().length > 0);

  const { texts: customerMessages, piiCategoriesFound } = scrubPiiArray(rawCustomerTurns);
  for (const cat of piiCategoriesFound) piiSink.add(cat);

  const confidence =
    typeof conv.min_score === "number" && Number.isFinite(conv.min_score)
      ? conv.min_score
      : null;

  return {
    id: conv.id,
    // The opening customer turn stands in for a title — Chatbase's auto-titles
    // are v2-only, and the first question is the clearer intent signal.
    title: truncateText(oneLine(customerMessages[0] ?? "")),
    agent: agentName,
    channel: conv.source ?? "unknown",
    customerMessages,
    turnCount: customerMessages.length,
    answerConfidence: confidence,
    createdAt: conv.created_at,
  };
}

// ── Agent response detection ──

const AGENT_RESPONSE_PATTERNS: RegExp[] = [
  // Common agent closings & pleasantries
  /happy to help/i,
  /hope this helps/i,
  /let me know if/i,
  /don't hesitate/i,
  /do not hesitate/i,
  /feel free to/i,
  /is there anything else/i,
  /glad (to |you |we )/i,
  /pleasure (to |helping)/i,
  /(best|warm|kind) regards/i,
  // Apologies & acknowledgments
  /i apologize for/i,
  /we apologize for/i,
  /sorry for the inconvenience/i,
  /thank you for (reaching|contacting|writing|your patience)/i,
  /thanks for (reaching|contacting|writing|your patience)/i,
  /thanks (so much )?for checking in/i,
  /bringing this to our attention/i,
  // Agent action language
  /i've (checked|looked into|forwarded|sent|updated|resolved|fixed|escalated)/i,
  /we've (identified|checked|looked|resolved|fixed|addressed|updated|escalated)/i,
  /has been (resolved|fixed|addressed|updated|escalated)/i,
  /this has been flagged/i,
  /our (support|engineering|developers)/i,
  /i can help with that/i,
  // System / automated text
  /ai-generated draft/i,
  /your request .* could(n't| not) be created/i,
  // Generic support-agent phrasing
  /we're aiming to .* get back to you/i,
  /before i proceed/i,
];

// Two patterns contain ".*", which is quadratic on long repetitive text.
// Agent phrasing shows up early, so a prefix is enough.
const AGENT_CHECK_MAX_CHARS = 2_000;

export function isLikelyAgentResponse(text: string): boolean {
  if (!text) {
    return true;
  }
  const start = text.slice(0, AGENT_CHECK_MAX_CHARS);
  return AGENT_RESPONSE_PATTERNS.some((pattern) => pattern.test(start));
}

// ── Shared response-shaping helpers ──

/**
 * An error's message, scrubbed. Error text can carry API response bodies, and
 * MCP clients save stderr to log files, so use this for logs and output alike.
 */
export function safeMessage(error: unknown): string {
  return scrubPii(error instanceof Error ? error.message : String(error)).text;
}

/**
 * Defuse images, links and HTML in customer text placed in markdown, so a
 * ticket can't make a rendered plan load a remote image.
 */
export function escapeMarkdown(text: string): string {
  return text.replace(/\]\(/g, "]\\(").replace(/</g, "&lt;");
}

export function toErrorResult(error: unknown) {
  const message = error instanceof Error ? safeMessage(error) : "Unknown error";
  return {
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    isError: true as const,
  };
}

export function buildLookupMaps(
  conversations: FormattedConversation[],
  featureRequests: FormattedFeatureRequest[],
  deflected: FormattedDeflectedConversation[] = []
): {
  convMap: Map<string, FormattedConversation>;
  reqMap: Map<string, FormattedFeatureRequest>;
  deflectedMap: Map<string, FormattedDeflectedConversation>;
} {
  const convMap = new Map<string, FormattedConversation>();
  for (const conv of conversations) convMap.set(`hs-${conv.id}`, conv);
  const reqMap = new Map<string, FormattedFeatureRequest>();
  for (const req of featureRequests) reqMap.set(`pl-${req.id}`, req);
  const deflectedMap = new Map<string, FormattedDeflectedConversation>();
  for (const conv of deflected) deflectedMap.set(`cb-${conv.id}`, conv);
  return { convMap, reqMap, deflectedMap };
}

export function signalTypeOf(
  theme: ThemeMatch
): "convergent" | "reactive" | "proactive" | "deflected" {
  if (theme.convergent) return "convergent";
  if (theme.reactive_count > 0) return "reactive";
  if (theme.proactive_count > 0) return "proactive";
  // Only chat conversations mention it — nobody has filed a ticket or a request.
  return "deflected";
}

const MAX_TITLES = 50;

export function capTitles(dataPoints: ThemeMatch["data_points"]): {
  data_points_total: number;
  data_point_titles: string[];
  data_point_titles_truncated?: true;
} {
  const allTitles = dataPoints.map((dp) => dp.title);
  return {
    data_points_total: allTitles.length,
    data_point_titles: allTitles.slice(0, MAX_TITLES),
    ...(allTitles.length > MAX_TITLES && {
      data_point_titles_truncated: true as const,
    }),
  };
}

// ── Quote extraction for product plans ──

/** Take one from each source in turn, so tickets can't fill every quote slot. */
function interleaveSources(dataPoints: ThemeDataPoint[]): ThemeDataPoint[] {
  const order: SignalType[] = ["REACTIVE", "PROACTIVE", "DEFLECTED"];
  const queues = order.map((source) => dataPoints.filter((dp) => dp.source === source));
  const longest = Math.max(...queues.map((queue) => queue.length));

  return Array.from({ length: longest }, (_, i) => queues.map((queue) => queue[i]))
    .flat()
    .filter((dp) => dp !== undefined);
}

function quoteChat(conv: FormattedDeflectedConversation, matchedTurn: number): string | null {
  // role === "user" already guarantees customer voice, so the agent-text
  // heuristics that the HelpScout path needs do not apply here.
  const message = oneLine(conv.customerMessages[matchedTurn] ?? "");
  if (!message) {
    return null;
  }
  const confidence =
    conv.answerConfidence === null ? "" : `, answer confidence ${conv.answerConfidence.toFixed(2)}`;
  return `[AI chat${confidence}] "${truncateText(message)}"`;
}

function quoteTicket(conv: FormattedConversation): string | null {
  // Prefer the customer's message; fall back to the subject. Neither, if both
  // look like agent text: no quote beats a wrong one.
  const text = [oneLine(conv.customerMessages[0] ?? ""), conv.subject].find(
    (candidate) => !isLikelyAgentResponse(candidate)
  );
  return text ? `[Support ticket] "${truncateText(text)}"` : null;
}

function quoteRequest(req: FormattedFeatureRequest): string {
  const comment = req.comments.find((c) => c.role !== ADMIN_ROLE)?.comment ?? "";
  const text = isLikelyAgentResponse(comment) ? req.title : oneLine(comment);
  // Declined requests still count as demand, so show the status.
  const status = req.status ? `, ${req.status}` : "";
  return `[Feature request, ${req.votes_count} votes${status}] "${truncateText(text)}"`;
}

export function extractQuotesForTheme(
  themeDataPoints: ThemeDataPoint[],
  conversationMap: Map<string, FormattedConversation>,
  featureRequestMap: Map<string, FormattedFeatureRequest>,
  maxQuotes: number = 3,
  deflectedMap: Map<string, FormattedDeflectedConversation> = new Map()
): string[] {
  const quotes: string[] = [];

  for (const dp of interleaveSources(themeDataPoints)) {
    if (quotes.length >= maxQuotes) {
      break;
    }
    const chat = deflectedMap.get(dp.id);
    const ticket = conversationMap.get(dp.id);
    const request = featureRequestMap.get(dp.id);
    const quote =
      (chat && quoteChat(chat, dp.matched_turn ?? 0)) ||
      (ticket && quoteTicket(ticket)) ||
      (request && quoteRequest(request));
    if (quote) {
      quotes.push(quote);
    }
  }

  return quotes.length > 0 ? quotes : ["No direct customer quote available"];
}

// ── Detail level trimming ──

// From here up, most scored chats got a low-confidence answer.
const SELF_SERVE_WEAK_RATE = 0.5;

export function buildEvidenceSummary(theme: ThemeMatch): string {
  // deflected_count is tolerated as absent — an analysis produced before the
  // Chatbase source existed still has to summarise cleanly rather than as NaN.
  const deflectedCount = theme.deflected_count ?? 0;
  const total = theme.reactive_count + theme.proactive_count + deflectedCount;
  const parts: string[] = [];
  if (theme.reactive_count > 0) parts.push(`${theme.reactive_count} support tickets`);
  if (theme.proactive_count > 0) parts.push(`${theme.proactive_count} feature requests`);
  if (deflectedCount > 0) parts.push(`${deflectedCount} AI chat conversations`);
  let summary = `${total} signals (${parts.join(", ")}).`;
  if (theme.convergent) {
    summary += " Convergent: appears in both support and feature requests (2x priority boost).";
  }
  if (theme.shipped_count > 0) {
    const plural = theme.shipped_count === 1 ? "" : "s";
    summary += ` ${theme.shipped_count} related request${plural} already shipped (not scored).`;
  }
  if (theme.self_serve_failure_rate != null && deflectedCount > 0) {
    const scored = theme.scored_chat_count;
    const failPct = Math.round(theme.self_serve_failure_rate * 100);
    summary +=
      ` The AI agent answered with low confidence in ${failPct}% of the ${scored} ` +
      `chat${scored === 1 ? "" : "s"} with a confidence score`;
    summary +=
      theme.self_serve_failure_rate >= SELF_SERVE_WEAK_RATE
        ? ", so self-serve often does not resolve it."
        : ".";
  }
  return summary;
}

export function trimAnalysisForDetail(
  analysis: AnalysisResult,
  level: DetailLevel,
  conversations: FormattedConversation[],
  featureRequests: FormattedFeatureRequest[],
  deflected: FormattedDeflectedConversation[] = []
): unknown {
  if (level === "full") return analysis;

  const { convMap, reqMap, deflectedMap } = buildLookupMaps(
    conversations,
    featureRequests,
    deflected
  );

  const themes = analysis.themes.map((theme) => {
    const quotes = extractQuotesForTheme(
      theme.data_points,
      convMap,
      reqMap,
      3,
      deflectedMap
    );

    const base = {
      theme_id: theme.theme_id,
      label: theme.label,
      category: theme.category,
      priority_score: theme.priority_score,
      convergent: theme.convergent,
      signal_type: signalTypeOf(theme),
      reactive_count: theme.reactive_count,
      proactive_count: theme.proactive_count,
      ...(theme.shipped_count > 0 && { shipped_count: theme.shipped_count }),
      ...(theme.deflected_count > 0 && {
        deflected_count: theme.deflected_count,
        self_serve_failure_rate: theme.self_serve_failure_rate,
        mean_answer_confidence: theme.mean_answer_confidence,
        scored_chat_count: theme.scored_chat_count,
      }),
      evidence_summary: buildEvidenceSummary(theme),
      representative_quotes: quotes,
    };

    if (level === "summary") return base;

    // standard: add sub-scores + data point titles (capped)
    return {
      ...base,
      frequency_score: theme.frequency_score,
      severity_score: theme.severity_score,
      vote_momentum_score: theme.vote_momentum_score,
      ...capTitles(theme.data_points),
    };
  });

  const emergingLimit = level === "summary" ? 5 : 10;
  const emerging_themes = analysis.emerging_themes
    .slice(0, emergingLimit)
    .map((e) => {
      if (level === "summary") {
        return { pattern: e.ngram, frequency: e.frequency };
      }
      return {
        pattern: e.ngram,
        frequency: e.frequency,
        sample_titles: e.data_points.slice(0, 3).map((dp) => dp.title),
      };
    });

  return {
    config_version: analysis.config_version,
    known_themes_count: analysis.known_themes_count,
    total_data_points: analysis.total_data_points,
    reactive_count: analysis.reactive_count,
    proactive_count: analysis.proactive_count,
    ...(analysis.shipped_count > 0 && { shipped_count: analysis.shipped_count }),
    ...(analysis.deflected_count > 0 && { deflected_count: analysis.deflected_count }),
    ...(analysis.chatbase_sources && { chatbase_sources: analysis.chatbase_sources }),
    themes,
    emerging_themes,
    unmatched_count: analysis.unmatched_count,
  };
}

// ── Theme evidence (drill-down) ──

export type EvidenceSource = "all" | "tickets" | "feature_requests" | "chats";

/**
 * One record behind a theme: identifiers, links and metadata, plus the same
 * scrubbed titles the analysis already exposes (for a chat, its opening
 * customer message, truncated). Previews, descriptions, comments, tags and
 * later chat turns never appear here.
 */
export type EvidenceRecord =
  | {
      type: "ticket";
      ticket_number: number;
      conversation_id: number;
      subject: string;
      status: string;
      thread_count: number;
      created_at: string;
    }
  | {
      type: "feature_request";
      id: string;
      title: string;
      url?: string;
      votes: number;
      comments_count: number;
      status: string | null;
      portal: string;
      created_at: string;
    }
  | {
      type: "chat";
      id: string;
      first_message: string;
      channel: string;
      agent: string;
      answer_confidence: number | null;
      created_at: string;
    };

export interface ThemeEvidence {
  // Records per source for the whole theme, before the source filter and limit.
  counts: { tickets: number; feature_requests: number; chats: number };
  truncated: boolean;
  evidence: EvidenceRecord[];
}

const EVIDENCE_TYPE_BY_SOURCE: Record<Exclude<EvidenceSource, "all">, EvidenceRecord["type"]> = {
  tickets: "ticket",
  feature_requests: "feature_request",
  chats: "chat",
};

function toEvidenceRecord(
  id: string,
  maps: ReturnType<typeof buildLookupMaps>
): EvidenceRecord | undefined {
  const conv = maps.convMap.get(id);
  if (conv) {
    return {
      type: "ticket",
      ticket_number: conv.number,
      conversation_id: conv.id,
      subject: conv.subject,
      status: conv.status,
      thread_count: conv.threadCount,
      created_at: conv.createdAt,
    };
  }

  const req = maps.reqMap.get(id);
  if (req) {
    return {
      type: "feature_request",
      id: req.id,
      title: req.title,
      ...(req.url !== undefined && { url: req.url }),
      votes: req.votes_count,
      comments_count: req.comments_count,
      status: req.status,
      portal: req.portal,
      created_at: req.created_at,
    };
  }

  const chat = maps.deflectedMap.get(id);
  if (chat) {
    return {
      type: "chat",
      id: chat.id,
      first_message: truncateText(chat.title),
      channel: chat.channel,
      agent: chat.agent,
      answer_confidence: chat.answerConfidence,
      created_at: chat.createdAt,
    };
  }

  return undefined;
}

// Newest first; an unparseable date sorts last.
function createdMsOf(record: EvidenceRecord): number {
  const ms = new Date(record.created_at).getTime();
  return Number.isFinite(ms) ? ms : -Infinity;
}

/** The records behind one theme, newest first, at most `limit` per source. */
export function buildThemeEvidence(
  theme: ThemeMatch,
  conversations: FormattedConversation[],
  featureRequests: FormattedFeatureRequest[],
  deflected: FormattedDeflectedConversation[],
  options: { source: EvidenceSource; limit: number }
): ThemeEvidence {
  const maps = buildLookupMaps(conversations, featureRequests, deflected);

  const all: EvidenceRecord[] = [];
  for (const dp of theme.data_points) {
    const record = toEvidenceRecord(dp.id, maps);
    if (record) {
      all.push(record);
    }
  }

  const counts = {
    tickets: all.filter((r) => r.type === "ticket").length,
    feature_requests: all.filter((r) => r.type === "feature_request").length,
    chats: all.filter((r) => r.type === "chat").length,
  };

  // Newest first within each source, capped per source so a high-volume
  // source (chats) can't push the others off the list.
  const byNewest = (a: EvidenceRecord, b: EvidenceRecord) => createdMsOf(b) - createdMsOf(a);
  const types =
    options.source === "all"
      ? Object.values(EVIDENCE_TYPE_BY_SOURCE)
      : [EVIDENCE_TYPE_BY_SOURCE[options.source]];

  let truncated = false;
  const kept: EvidenceRecord[] = [];
  for (const type of types) {
    const ofType = all.filter((r) => r.type === type).sort(byNewest);
    truncated ||= ofType.length > options.limit;
    kept.push(...ofType.slice(0, options.limit));
  }

  return { counts, truncated, evidence: kept.sort(byNewest) };
}
