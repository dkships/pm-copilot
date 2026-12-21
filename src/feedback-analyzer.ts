import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// ── Types ──

/**
 * REACTIVE  — support tickets: something is broken.
 * PROACTIVE — feature requests: something is wanted.
 * DEFLECTED — AI support agent conversations: something was asked and answered
 *             (or not) without ever becoming a ticket. Counts toward frequency
 *             like any other signal, but contributes to neither the severity nor
 *             the vote-momentum term, and does not affect the convergence boost.
 */
export type SignalType = "REACTIVE" | "PROACTIVE" | "DEFLECTED";
export type DetailLevel = "summary" | "standard" | "full";

export interface DataPoint {
  id: string;
  source: SignalType;
  title: string;
  text: string; // cleaned concat of all text
  /** A chat's customer turns, lowercased, to find which one matched a theme. */
  turns?: string[];
  created_at: string;
  metadata: {
    tags?: string[];
    votes?: number;
    comments_count?: number;
    thread_count?: number;
    portal?: string;
    agent?: string;
    /** Lowest answer confidence in a deflected conversation, 0–1. */
    answer_confidence?: number | null;
  };
}

export interface ThemeDataPoint {
  id: string;
  source: SignalType;
  title: string;
  /** Chats only: index of the first customer turn that matched the theme. */
  matched_turn?: number;
}

export interface ThemeMatch {
  theme_id: string;
  label: string;
  category: string;
  reactive_count: number;
  proactive_count: number;
  deflected_count: number;
  convergent: boolean;
  frequency_score: number;
  severity_score: number;
  vote_momentum_score: number;
  priority_score: number;
  /**
   * Share of this theme's deflected conversations where the AI agent's lowest
   * answer confidence fell below SELF_SERVE_FAILURE_THRESHOLD. High values mean
   * customers ask about this and self-serve does not resolve it. Null when the
   * theme has no deflected signals carrying a confidence score.
   */
  self_serve_failure_rate: number | null;
  /** Mean lowest-answer-confidence across this theme's deflected conversations. */
  mean_answer_confidence: number | null;
  /** Deflected conversations that carry a confidence score: the rate's denominator. */
  scored_chat_count: number;
  /** Feature requests on this theme that already shipped. Context, never scored. */
  shipped_count: number;
  data_points: ThemeDataPoint[];
}

export interface EmergingTheme {
  ngram: string;
  frequency: number;
  data_points: Array<{ id: string; source: SignalType; title: string }>;
}

export interface AnalysisResult {
  config_version: number;
  known_themes_count: number;
  total_data_points: number;
  reactive_count: number;
  proactive_count: number;
  /** Requests left out of every count above because they already shipped. */
  shipped_count: number;
  deflected_count: number;
  /**
   * Deflected conversation count by channel ("Widget or Iframe", "WhatsApp", …).
   * Present only when the analysis includes deflected conversations.
   */
  chatbase_sources?: Record<string, number>;
  themes: ThemeMatch[];
  emerging_themes: EmergingTheme[];
  unmatched_count: number;
}

export interface ThemeDefinition {
  id: string;
  label: string;
  keywords: string[];
  category: string;
}

export interface ThemesConfig {
  version: number;
  themes: ThemeDefinition[];
  stop_words: string[];
  emerging_theme_min_frequency: number;
  /** ProductLift status names that mean "done". Omit for the defaults. */
  shipped_statuses?: string[];
}

// ── Formatted shapes from index.ts ──

export interface FormattedConversation {
  id: number;
  number: number;
  subject: string;
  status: string;
  createdAt: string;
  closedAt: string | null;
  customerEmail: string;
  tags: string[];
  preview: string;
  customerMessages: string[];
  threadCount: number;
}

export interface FormattedDeflectedConversation {
  id: string;
  /** Chatbase auto-titles are not available on the v1 endpoint; this is the
   *  customer's opening message, which is a better theme signal anyway. */
  title: string;
  agent: string;
  /** Widget or Iframe, API, WhatsApp, … */
  channel: string;
  /** Customer turns only. Assistant replies never leave the server. */
  customerMessages: string[];
  turnCount: number;
  answerConfidence: number | null;
  createdAt: string;
}

export interface FormattedFeatureRequest {
  id: string;
  title: string;
  description: string;
  status: string | null;
  category: string | null;
  votes_count: number;
  comments_count: number;
  portal: string;
  url?: string;
  created_at: string;
  updated_at: string;
  // Commenter names are deliberately excluded — only the role leaves the server
  comments: Array<{
    role: string;
    comment: string;
    created_at: string | null;
  }>;
}

// ── Config loader ──

export function loadThemesConfig(): ThemesConfig {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const configPath = resolve(__dirname, "..", "themes.config.json");
  let config: ThemesConfig;
  try {
    const raw = readFileSync(configPath, "utf-8");
    config = JSON.parse(raw) as ThemesConfig;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Failed to load themes.config.json (${configPath}): ${msg}. ` +
        "The file must exist at the project root and contain valid JSON."
    );
  }
  return validateThemesConfig(config);
}

/**
 * The config is hand-edited, so name the mistake. An empty keyword would
 * otherwise match every signal, and a missing field fails far from its cause.
 */
export function validateThemesConfig(config: unknown): ThemesConfig {
  const invalid = (problem: string) => new Error(`Invalid themes.config.json: ${problem}`);
  const isFilled = (value: unknown) => typeof value === "string" && value.trim().length > 0;

  const { themes, stop_words, emerging_theme_min_frequency, shipped_statuses } =
    (config ?? {}) as Partial<ThemesConfig>;
  if (!Array.isArray(themes)) {
    throw invalid('"themes" must be an array of theme definitions.');
  }
  for (const [index, theme] of themes.entries()) {
    if (!isFilled(theme.id) || !isFilled(theme.label)) {
      throw invalid(`theme ${index + 1} needs an "id" and a "label".`);
    }
    if (!Array.isArray(theme.keywords) || theme.keywords.length === 0 || !theme.keywords.every(isFilled)) {
      throw invalid(`theme "${theme.id}" needs a "keywords" list with no empty entries.`);
    }
  }
  if (!Array.isArray(stop_words)) {
    throw invalid('"stop_words" must be an array.');
  }
  if (typeof emerging_theme_min_frequency !== "number" || !(emerging_theme_min_frequency >= 1)) {
    throw invalid('"emerging_theme_min_frequency" must be a number of 1 or more.');
  }
  if (shipped_statuses !== undefined && !(Array.isArray(shipped_statuses) && shipped_statuses.every(isFilled))) {
    throw invalid('"shipped_statuses" must be an array of status names with no empty entries.');
  }
  return config as ThemesConfig;
}

// ── Shipped requests ──

// ProductLift's API doesn't say which statuses mean "done", and portals can
// rename them, so match on the name.
const DEFAULT_SHIPPED_STATUSES = [
  "Completed",
  "Complete",
  "Done",
  "Fixed",
  "Shipped",
  "Released",
  "Launched",
  "Live",
  "Already available",
];

/** Lowercase, without emoji or punctuation around the name: "Done ✅" is "done". */
function statusKey(status: string): string {
  return status.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

/**
 * True when a request's demand has been met. Declined requests are not
 * shipped: people still want them.
 */
export function isShipped(status: string | null | undefined, config: ThemesConfig): boolean {
  if (!status) {
    return false;
  }
  const names = config.shipped_statuses ?? DEFAULT_SHIPPED_STATUSES;
  return names.some((name) => statusKey(name) === statusKey(status));
}

// ── Data normalization ──

// Keeps a phrase from forming across two fields ("extra credit" + "card trick").
const FIELD_SEPARATOR = " | ";

function conversationToDataPoint(conv: FormattedConversation): DataPoint {
  // customerMessages holds the same preview, so it adds nothing here.
  const textParts = [conv.subject, conv.preview];
  return {
    id: `hs-${conv.id}`,
    source: "REACTIVE",
    title: conv.subject,
    text: textParts.join(FIELD_SEPARATOR).toLowerCase(),
    created_at: conv.createdAt,
    metadata: {
      tags: conv.tags,
      thread_count: conv.threadCount,
    },
  };
}

function deflectedToDataPoint(conv: FormattedDeflectedConversation): DataPoint {
  // The title is the first message, shortened. Matching on it could turn half a
  // word into a keyword.
  const turns = conv.customerMessages.map((message) => message.toLowerCase());
  return {
    id: `cb-${conv.id}`,
    source: "DEFLECTED",
    title: conv.title,
    text: turns.join(FIELD_SEPARATOR),
    turns,
    created_at: conv.createdAt,
    metadata: {
      agent: conv.agent,
      answer_confidence: conv.answerConfidence,
    },
  };
}

function featureRequestToDataPoint(req: FormattedFeatureRequest): DataPoint {
  // Admin replies are excluded by design: staff wording ("added to the
  // roadmap") is not customer signal and must not become a theme or n-gram.
  const textParts = [
    req.title,
    req.description,
    ...req.comments.filter((c) => c.role !== "admin").map((c) => c.comment),
  ];
  return {
    id: `pl-${req.id}`,
    source: "PROACTIVE",
    title: req.title,
    text: textParts.join(FIELD_SEPARATOR).toLowerCase(),
    created_at: req.created_at,
    metadata: {
      votes: req.votes_count,
      comments_count: req.comments_count,
      portal: req.portal,
    },
  };
}

// ── Theme matching ──

// Keywords compiled once per analysis run instead of per data point. Every
// keyword, single- or multi-word, matches on word boundaries with an optional
// regular plural suffix (escaped, case-insensitive, no `g` flag — a shared `g`
// regex is stateful). Multi-word keywords used to match as raw substrings, so
// "sign in" fired on "design in" and "500 error" on "1500 error".
//
// The plural suffix matters more than it looks. Without it `plan` misses "plans"
// and `tier` misses "tiers", and the config listed plurals only where someone
// happened to think of it ("booking"/"bookings" both present, "tier" alone).
// Irregular plurals still need listing explicitly — `(?:e?s)?` does not cover
// entry/entries.
//
// Word boundaries are spelled out because \b only knows ASCII letters, so a
// keyword ending in "é" never matched. A space in a keyword also matches a
// hyphen or a line break: "white label" covers "white-label".
//
// All of a theme's keywords share one regex: 4x less CPU than one regex each.
function compileKeywords(keywords: string[]): RegExp {
  const alternatives = keywords
    .map((kw) => kw.trim().split(/\s+/).map(escapeRegex).join("[\\s-]+"))
    .join("|");
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alternatives})(?:e?s)?(?![\\p{L}\\p{N}_])`, "iu");
}

export function matchesTheme(text: string, keywords: string[]): boolean {
  return compileKeywords(keywords).test(text);
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ── Scoring ──

const RECENCY_MAX_BOOST = 30;
const RECENCY_HALF_LIFE_DAYS = 7;

const SEVERITY_TAG_BOOST: Record<string, number> = {
  bug: 20,
  urgent: 25,
  escalation: 30,
  escalated: 30,
  critical: 25,
};

function computeSeverityScore(points: DataPoint[]): number {
  const reactive = points.filter((p) => p.source === "REACTIVE");
  if (reactive.length === 0) return 0;

  let totalScore = 0;
  const now = Date.now();

  for (const p of reactive) {
    let pointScore = 0;

    // Thread count contributes (more back-and-forth = more severe).
    // A zero/missing count gets the baseline of 1 so the term never zeroes out.
    const threads = p.metadata.thread_count || 1;
    pointScore += Math.min(threads * 10, 50); // cap at 50

    // Recency: exponential decay (half-life of 7 days). Unparseable dates get
    // no boost (age treated as Infinity); future dates clamp to age 0.
    const createdMs = new Date(p.created_at).getTime();
    const ageDays = Number.isFinite(createdMs)
      ? Math.max(0, now - createdMs) / (1000 * 60 * 60 * 24)
      : Infinity;
    const recencyBoost = RECENCY_MAX_BOOST * Math.pow(0.5, ageDays / RECENCY_HALF_LIFE_DAYS);
    pointScore += recencyBoost;

    // Tag boost: one per point, the highest matching tag, so the score
    // doesn't depend on the order HelpScout returns tags in.
    let tagBoost = 0;
    for (const tag of p.metadata.tags ?? []) {
      tagBoost = Math.max(tagBoost, SEVERITY_TAG_BOOST[tag.toLowerCase()] ?? 0);
    }
    pointScore += tagBoost;

    totalScore += pointScore;
  }

  // Average per reactive point, cap at 100
  return Math.min(totalScore / reactive.length, 100);
}

/** Below this, treat the AI agent as having failed to resolve the question. */
const SELF_SERVE_FAILURE_THRESHOLD = 0.5;

function computeDeflectionQuality(points: DataPoint[]): {
  self_serve_failure_rate: number | null;
  mean_answer_confidence: number | null;
  scored_chat_count: number;
} {
  const scores = points
    .filter((p) => p.source === "DEFLECTED")
    .map((p) => p.metadata.answer_confidence)
    .filter((s): s is number => typeof s === "number" && Number.isFinite(s));

  if (scores.length === 0) {
    return { self_serve_failure_rate: null, mean_answer_confidence: null, scored_chat_count: 0 };
  }

  const failures = scores.filter((s) => s < SELF_SERVE_FAILURE_THRESHOLD).length;
  const mean = scores.reduce((sum, s) => sum + s, 0) / scores.length;
  return {
    self_serve_failure_rate: round2(failures / scores.length),
    mean_answer_confidence: round2(mean),
    scored_chat_count: scores.length,
  };
}

function computeVoteMomentum(points: DataPoint[]): number {
  const proactive = points.filter((p) => p.source === "PROACTIVE");
  if (proactive.length === 0) return 0;

  let totalVotes = 0;
  let totalComments = 0;

  for (const p of proactive) {
    totalVotes += p.metadata.votes ?? 0;
    totalComments += p.metadata.comments_count ?? 0;
  }

  // Raw score: 80% votes + 20% comments
  return totalVotes * 0.8 + totalComments * 0.2;
}

// ── Emerging theme detection ──

function tokenize(text: string, stopWords: Set<string>): string[] {
  return text
    // Drop PII-redaction placeholders so "email redacted" never surfaces as an n-gram
    .replace(/\[(?:ssn|cc|email|phone) redacted\]/gi, " ")
    // Letters of any language, and apostrophes inside a word ("doesn't").
    .replace(/’/g, "'")
    .split(/[^\p{L}\p{N}']+/u)
    .map((w) => w.replace(/^'+|'+$/g, ""))
    .filter((w) => w.length > 2 && !stopWords.has(w));
}

function extractNgrams(tokens: string[]): string[] {
  const ngrams: string[] = [];
  for (let i = 0; i < tokens.length - 1; i++) {
    ngrams.push(`${tokens[i]} ${tokens[i + 1]}`);
  }
  for (let i = 0; i < tokens.length - 2; i++) {
    ngrams.push(`${tokens[i]} ${tokens[i + 1]} ${tokens[i + 2]}`);
  }
  return ngrams;
}

function detectEmergingThemes(
  unmatchedPoints: DataPoint[],
  stopWords: Set<string>,
  minFrequency: number
): EmergingTheme[] {
  // Count n-gram frequency across all unmatched points, tracking which points contain each
  const ngramToPoints = new Map<string, Set<number>>();

  for (let i = 0; i < unmatchedPoints.length; i++) {
    const tokens = tokenize(unmatchedPoints[i]!.text, stopWords);
    const ngrams = extractNgrams(tokens);
    const seen = new Set<string>();
    for (const ng of ngrams) {
      if (seen.has(ng)) continue; // count once per data point
      seen.add(ng);
      if (!ngramToPoints.has(ng)) ngramToPoints.set(ng, new Set());
      ngramToPoints.get(ng)!.add(i);
    }
  }

  // Sort by frequency descending
  const sorted = [...ngramToPoints.entries()]
    .filter(([, pts]) => pts.size >= minFrequency)
    .sort((a, b) => b[1].size - a[1].size);

  // Greedy clustering: claim data points
  const claimed = new Set<number>();
  const emerging: EmergingTheme[] = [];

  for (const [ngram, pointIndices] of sorted) {
    const unclaimed = [...pointIndices].filter((i) => !claimed.has(i));
    if (unclaimed.length < minFrequency) continue;

    for (const i of unclaimed) claimed.add(i);

    emerging.push({
      ngram,
      frequency: unclaimed.length,
      data_points: unclaimed.map((i) => {
        const p = unmatchedPoints[i]!;
        return { id: p.id, source: p.source, title: p.title };
      }),
    });
  }

  // Claiming shrinks later patterns, so order by the count that is reported.
  return emerging.sort((a, b) => b.frequency - a.frequency);
}

// ── Main analysis function ──

export function analyzeFeedback(
  conversations: FormattedConversation[],
  featureRequests: FormattedFeatureRequest[],
  config: ThemesConfig,
  deflected: FormattedDeflectedConversation[] = []
): AnalysisResult {
  // Votes on a shipped request are for something people now have.
  const openRequests = featureRequests.filter((r) => !isShipped(r.status, config));
  const shippedPoints = featureRequests
    .filter((r) => isShipped(r.status, config))
    .map(featureRequestToDataPoint);

  // Normalize to DataPoints
  const dataPoints: DataPoint[] = [
    ...conversations.map(conversationToDataPoint),
    ...openRequests.map(featureRequestToDataPoint),
    ...deflected.map(deflectedToDataPoint),
  ];

  // Match data points to themes. Compile keywords once per run — the config
  // is re-read per request (hot-editable), so this must not be module-cached.
  const themeMatches = new Map<string, DataPoint[]>();
  const matchedIds = new Set<string>();

  const compiledThemes = config.themes.map((theme) => ({
    theme,
    compiled: compileKeywords(theme.keywords),
  }));

  for (const theme of config.themes) {
    themeMatches.set(theme.id, []);
  }

  for (const dp of dataPoints) {
    for (const { theme, compiled } of compiledThemes) {
      if (compiled.test(dp.text)) {
        themeMatches.get(theme.id)?.push(dp);
        matchedIds.add(dp.id);
      }
    }
  }

  // Compute raw scores for normalization
  const frequencyCounts: number[] = [];
  const rawVoteMomentums: number[] = [];

  for (const theme of config.themes) {
    const points = themeMatches.get(theme.id) ?? [];
    frequencyCounts.push(points.length);
    rawVoteMomentums.push(computeVoteMomentum(points));
  }

  const maxFrequency = Math.max(...frequencyCounts, 1);
  const maxVoteMomentum = Math.max(...rawVoteMomentums, 1);

  // Build ThemeMatch results
  const themes: ThemeMatch[] = [];

  for (const [i, { theme, compiled }] of compiledThemes.entries()) {
    const points = themeMatches.get(theme.id) ?? [];
    if (points.length === 0) continue;

    const reactiveCount = points.filter((p) => p.source === "REACTIVE").length;
    const proactiveCount = points.filter((p) => p.source === "PROACTIVE").length;
    const deflectedCount = points.filter((p) => p.source === "DEFLECTED").length;
    // Convergence stays a support-plus-requests test. Deflected signals are
    // evidence, not a third leg of the highest-confidence rule — folding them in
    // would change every published priority score.
    const convergent = reactiveCount > 0 && proactiveCount > 0;

    const frequencyScore = (frequencyCounts[i]! / maxFrequency) * 100;
    const severityScore = computeSeverityScore(points);
    const voteMomentumScore =
      (rawVoteMomentums[i]! / maxVoteMomentum) * 100;

    const convergenceBoost = convergent ? 2 : 1;
    const priorityScore =
      (frequencyScore * 0.35 +
        severityScore * 0.35 +
        voteMomentumScore * 0.3) *
      convergenceBoost;

    themes.push({
      theme_id: theme.id,
      label: theme.label,
      category: theme.category,
      reactive_count: reactiveCount,
      proactive_count: proactiveCount,
      deflected_count: deflectedCount,
      convergent,
      frequency_score: round2(frequencyScore),
      severity_score: round2(severityScore),
      vote_momentum_score: round2(voteMomentumScore),
      priority_score: round2(priorityScore),
      ...computeDeflectionQuality(points),
      shipped_count: shippedPoints.filter((p) => compiled.test(p.text)).length,
      data_points: points.map((p) => {
        const matchedTurn = p.turns?.findIndex((turn) => compiled.test(turn)) ?? -1;
        return {
          id: p.id,
          source: p.source,
          title: p.title,
          ...(matchedTurn >= 0 && { matched_turn: matchedTurn }),
        };
      }),
    });
  }

  // Sort by priority_score descending
  themes.sort((a, b) => b.priority_score - a.priority_score);

  // Emerging themes from unmatched data points
  const unmatchedPoints = dataPoints.filter((dp) => !matchedIds.has(dp.id));
  const stopWords = new Set(config.stop_words);
  const emergingThemes = detectEmergingThemes(
    unmatchedPoints,
    stopWords,
    config.emerging_theme_min_frequency
  );

  const chatbaseSources: Record<string, number> = {};
  for (const conv of deflected) {
    chatbaseSources[conv.channel] = (chatbaseSources[conv.channel] ?? 0) + 1;
  }

  return {
    config_version: config.version,
    known_themes_count: config.themes.length,
    total_data_points: dataPoints.length,
    reactive_count: conversations.length,
    proactive_count: openRequests.length,
    shipped_count: shippedPoints.length,
    deflected_count: deflected.length,
    ...(deflected.length > 0 && { chatbase_sources: chatbaseSources }),
    themes,
    emerging_themes: emergingThemes,
    unmatched_count: unmatchedPoints.length,
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
