import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyzeFeedback,
  matchesTheme,
  validateThemesConfig,
  type FormattedConversation,
  type FormattedDeflectedConversation,
  type FormattedFeatureRequest,
  type ThemesConfig,
} from "./feedback-analyzer.js";
import {
  buildEvidenceSummary,
  buildLookupMaps,
  extractQuotesForTheme,
  isLikelyAgentResponse,
} from "./format.js";

const NOW = new Date().toISOString();
const config: ThemesConfig = {
  version: 1,
  themes: [
    { id: "billing", label: "Billing", keywords: ["refund", "credit card"], category: "c" },
    { id: "plans", label: "Plans", keywords: ["plan"], category: "c" },
  ],
  stop_words: ["the"],
  emerging_theme_min_frequency: 3,
};

const ticket = (id: number, preview: string, subject = ""): FormattedConversation => ({
  id, number: id, subject, status: "active", createdAt: NOW, closedAt: null, customerEmail: "[REDACTED]",
  tags: [], preview, customerMessages: [preview], threadCount: 1,
});
const chat = (id: string, turns: string[], answerConfidence: number | null = null): FormattedDeflectedConversation => ({
  id, title: (turns[0] ?? "").slice(0, 200), agent: "a", channel: "API", customerMessages: turns,
  turnCount: turns.length, answerConfidence, createdAt: NOW,
});
const request = (id: string, title: string, status: string | null = null): FormattedFeatureRequest => ({
  id, title, description: "", status, category: null, votes_count: 300, comments_count: 0, portal: "p",
  created_at: NOW, updated_at: NOW, comments: [],
});

function quotesFor(
  tickets: FormattedConversation[], requests: FormattedFeatureRequest[], chats: FormattedDeflectedConversation[]
) {
  const theme = analyzeFeedback(tickets, requests, config, chats).themes[0];
  const { convMap, reqMap, deflectedMap } = buildLookupMaps(tickets, requests, chats);
  return extractQuotesForTheme(theme?.data_points ?? [], convMap, reqMap, 3, deflectedMap);
}

describe("theme matching", () => {
  it.each(["credit-card", "credit  card", "credit\ncard", "credit\u00A0cards"])("matches %j", (text) => {
    expect(matchesTheme(`my ${text} failed`, ["credit card"])).toBe(true);
  });

  it("matches a keyword ending in an accented letter", () => {
    expect(matchesTheme("un café ici", ["café"])).toBe(true);
    expect(matchesTheme("cafétéria", ["café"])).toBe(false);
  });

  it("does not match a word made by shortening a chat's title", () => {
    const text = `${"x".repeat(192)} planning a wedding`;
    const shortened = { ...chat("1", [text]), title: `${text.slice(0, 197)}...` };
    expect(analyzeFeedback([], [], config, [shortened]).themes).toEqual([]);
  });

  it("does not join the subject and preview into a phrase", () => {
    expect(analyzeFeedback([ticket(1, "card trick", "extra credit")], [], config).themes).toEqual([]);
  });
});

describe("emerging themes", () => {
  it("does not double a one-word opening message", () => {
    const chats = ["1", "2", "3"].map((id) => chat(id, ["Agent"]));
    expect(analyzeFeedback([], [], config, chats).emerging_themes).toEqual([]);
  });

  it("keeps contractions and accented words whole", () => {
    const tickets = [1, 2, 3].map((id) => ticket(id, "réservation supprimée"));
    expect(analyzeFeedback(tickets, [], config).emerging_themes[0]?.ngram).toBe("réservation supprimée");
    const broken = [1, 2, 3].map((id) => ticket(id, "widget doesn't"));
    expect(analyzeFeedback(broken, [], config).emerging_themes[0]?.ngram).toBe("widget doesn't");
  });

  it("orders patterns by the count it reports", () => {
    // "alpha beta" claims most of "beta gamma" and leaves it with 3.
    const tickets = [
      ...Array.from({ length: 6 }, (_, i) => ticket(i, "alpha beta gamma")),
      ...Array.from({ length: 4 }, (_, i) => ticket(10 + i, "alpha beta")),
      ...Array.from({ length: 3 }, (_, i) => ticket(20 + i, "beta gamma")),
      ...Array.from({ length: 5 }, (_, i) => ticket(30 + i, "delta epsilon")),
    ];
    const counts = analyzeFeedback(tickets, [], config).emerging_themes.map((e) => e.frequency);
    expect(counts).toEqual([...counts].sort((a, b) => b - a));
  });
});

describe("representative quotes", () => {
  it("quotes the chat turn that matched, not the greeting", () => {
    const quotes = quotesFor([], [], [chat("1", ["Hi", "I need a refund"])]);
    expect(quotes).toEqual(['[AI chat] "I need a refund"']);
  });

  it("quotes each source before repeating one", () => {
    const tickets = [1, 2, 3].map((id) => ticket(id, `refund ${id}`));
    const quotes = quotesFor(tickets, [request("r", "refund button")], [chat("c", ["refund pls"])]);
    expect(quotes.map((q) => q.slice(1, 8))).toEqual(["Support", "Feature", "AI chat"]);
  });

  it("shows a request's status, so a declined one is recognisable", () => {
    expect(quotesFor([], [request("r", "refund button", "Declined")], [])).toEqual([
      '[Feature request, 300 votes, Declined] "refund button"',
    ]);
  });

  it("does not mistake ordinary customer phrasing for an agent", () => {
    expect(isLikelyAgentResponse("Our team cannot open the workspace")).toBe(false);
    expect(isLikelyAgentResponse("How do I remove the powered by badge")).toBe(false);
  });
});

describe("self-serve sentence", () => {
  const summaryFor = (confidences: Array<number | null>) => {
    const chats = confidences.map((c, i) => chat(String(i), ["refund"], c));
    const theme = analyzeFeedback([], [], config, chats).themes[0];
    return theme ? buildEvidenceSummary(theme) : "";
  };

  it("does not claim self-serve fails when the agent was confident", () => {
    expect(summaryFor([0.9, 0.95])).not.toMatch(/does not resolve/);
  });

  it("counts only chats that have a score", () => {
    expect(summaryFor([0.2, null, null])).toContain("100% of the 1 chat with a confidence score");
  });
});

describe("validateThemesConfig", () => {
  const theme = config.themes[0];
  it.each([
    ["an empty keyword", { ...config, themes: [{ ...theme, keywords: [""] }] }],
    ["missing keywords", { ...config, themes: [{ id: "x", label: "X", category: "c" }] }],
    ["a missing minimum frequency", { ...config, emerging_theme_min_frequency: undefined }],
    ["missing stop words", { ...config, stop_words: undefined }],
  ])("rejects %s", (_name, bad) => {
    expect(() => validateThemesConfig(bad)).toThrow(/Invalid themes.config.json/);
  });

  it("accepts a valid config", () => {
    expect(validateThemesConfig(config)).toEqual(config);
  });
});

describe("eval gate", () => {
  it("rejects an empty fixture and accepts --min-f1=value", async () => {
    const { execFileSync } = await import("node:child_process");
    const dir = mkdtempSync(join(tmpdir(), "pm-copilot-eval-"));
    const run = (content: string, ...args: string[]) => {
      const fixture = join(dir, "f.jsonl");
      writeFileSync(fixture, content);
      try {
        execFileSync("node", ["scripts/eval-themes.mjs", `--fixture=${fixture}`, ...args], { stdio: "pipe" });
        return 0;
      } catch (error) {
        return (error as { status: number }).status;
      }
    };
    expect(run("")).not.toBe(0);
    expect(run('{"text":"zxqw","expected_themes":["billing-payment"],"register":"chat"}\n', "--min-f1=0.9")).not.toBe(0);
  });
});
