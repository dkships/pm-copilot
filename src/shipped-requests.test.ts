import { describe, expect, it } from "vitest";
import {
  analyzeFeedback,
  isShipped,
  validateThemesConfig,
  type FormattedConversation,
  type FormattedFeatureRequest,
  type ThemesConfig,
} from "./feedback-analyzer.js";
import { buildEvidenceSummary, trimAnalysisForDetail } from "./format.js";

const NOW = new Date().toISOString();
const config: ThemesConfig = {
  version: 1,
  themes: [
    { id: "calendar", label: "Calendar", keywords: ["calendar"], category: "c" },
    { id: "export", label: "Export", keywords: ["export"], category: "c" },
  ],
  stop_words: [],
  emerging_theme_min_frequency: 3,
};

const request = (id: string, title: string, status: string | null, votes = 1): FormattedFeatureRequest => ({
  id, title, description: "", status, category: null, votes_count: votes, comments_count: 0, portal: "p",
  created_at: NOW, updated_at: NOW, comments: [],
});
const ticket = (id: number, subject: string): FormattedConversation => ({
  id, number: id, subject, status: "active", createdAt: NOW, closedAt: null, customerEmail: "[REDACTED]",
  tags: [], preview: "", customerMessages: [], threadCount: 1,
});

describe("isShipped", () => {
  it.each(["Completed", " shipped ", "Done ✅", "🚀 Released", "Fixed"])("treats %j as shipped", (status) => {
    expect(isShipped(status, config)).toBe(true);
  });

  // A declined request is still unmet demand; "not done" must not match "done".
  it.each([null, "Planned", "In progress", "Won't do", "Declined", "Not done", "Won't fix", "Not fixed"])("treats %j as open", (status) => {
    expect(isShipped(status, config)).toBe(false);
  });

  it("uses the config's own names when it has them", () => {
    const custom = { ...config, shipped_statuses: ["Im Einsatz"] };
    expect(isShipped("im einsatz", custom)).toBe(true);
    expect(isShipped("Completed", custom)).toBe(false);
  });
});

describe("ranking with shipped requests", () => {
  const requests = [
    request("old", "calendar sync", "Completed", 400),
    request("new", "export to csv", "Planned", 12),
  ];

  it("ranks open demand above a shipped request with more votes", () => {
    const analysis = analyzeFeedback([], requests, config);
    expect(analysis.themes.map((t) => t.theme_id)).toEqual(["export"]);
    expect(analysis).toMatchObject({ proactive_count: 1, total_data_points: 1, shipped_count: 1 });
  });

  it("gives no convergence boost for a shipped request, but says it exists", () => {
    const tickets = [ticket(1, "calendar broken")];
    const theme = analyzeFeedback(tickets, requests, config).themes.find((t) => t.theme_id === "calendar");
    expect(theme).toMatchObject({ convergent: false, proactive_count: 0, vote_momentum_score: 0, shipped_count: 1 });
    expect(theme && buildEvidenceSummary(theme)).toContain("1 related request already shipped (not scored).");
  });

  it("does not mine shipped requests for emerging themes", () => {
    const shipped = ["1", "2", "3"].map((id) => request(id, "purple widget", "Shipped"));
    expect(analyzeFeedback([], shipped, config).emerging_themes).toEqual([]);
  });

  it("reports the counts at summary detail", () => {
    const tickets = [ticket(1, "calendar broken")];
    const analysis = analyzeFeedback(tickets, requests, config);
    const trimmed = trimAnalysisForDetail(analysis, "summary", tickets, requests);
    expect(trimmed).toMatchObject({ shipped_count: 1 });
    expect(JSON.stringify(trimmed)).toContain('"shipped_count":1');
  });
});

describe("shipped_statuses in the config", () => {
  it.each([["a string", "Done"], ["an empty entry", ["Done", ""]]])("rejects %s", (_name, value) => {
    expect(() => validateThemesConfig({ ...config, shipped_statuses: value })).toThrow(/shipped_statuses/);
  });

  it("allows an empty list, which counts every request", () => {
    const all = { ...config, shipped_statuses: [] };
    expect(isShipped("Completed", validateThemesConfig(all))).toBe(false);
  });
});
