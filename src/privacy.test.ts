import { afterEach, describe, expect, it, vi } from "vitest";
import { parseChatbaseKey } from "./chatbase.js";
import {
  escapeMarkdown,
  formatConversation,
  formatDeflectedConversation,
  formatFeatureRequest,
  isLikelyAgentResponse,
  safeMessage,
} from "./format.js";
import type { Conversation } from "./helpscout.js";
import { errorBody } from "./http.js";
import { scrubPii } from "./pii-scrubber.js";
import { parsePortalConfigs, type Comment, type FeatureRequest } from "./productlift.js";

const comment = (role: string, text: string): Comment => ({
  id: 1, comment: text, author: { id: "1", name: "Name", role }, pinned_to_top: false,
  tagged_for_changelog: false, parent_id: null, created_at: null, updated_at: null, url: "",
});
const feature = (overrides: Partial<FeatureRequest>): FeatureRequest => ({
  id: "1", title: "t", description: "", created_at: "", updated_at: "", comments: [], portal: "p", ...overrides,
});

describe("card numbers next to other digits", () => {
  it.each([
    ["4111 1111 1111 1111 12/27", "[CC REDACTED] 12/27"],
    ["4111 1111 1111 1111 123", "[CC REDACTED] 123"],
    ["4111111111111111 12/27", "[CC REDACTED] 12/27"],
    ["4242-4242-4242-4242 09/28 cvc 123", "[CC REDACTED] 09/28 cvc 123"],
    ["3782 822463 10005 12/27", "[CC REDACTED] 12/27"],
    ["1 4111 1111 1111 1111", "1 [CC REDACTED]"],
  ])("redacts %s", (text, expected) => {
    expect(scrubPii(text).text).toBe(expected);
  });
});

describe("realistic formats of the supported categories", () => {
  it.each([
    "jane%40example.com", "jane&#64;example.com", "josé@example.com", "anna@münchen.de",
    "jörg.müller@example.de", "mary.o'brien@example.com", "jane.doe<b>@</b>example.com",
    "jane.doe@<wbr>example.com", "jane\u200B@example.com", "jane＠example.com",
  ])("redacts the email %s whole", (text) => {
    expect(scrubPii(text).text).toBe("[EMAIL REDACTED]");
  });

  it.each([
    "555 - 123 - 4567", "(555)  123-4567", "555&nbsp;123&nbsp;4567", "555\u2013123\u20134567",
    "555\u2011123\u20114567", "555<b>-123-</b>4567", "555/123/4567", "+49 30/1234567",
    "+44 2079 460958", "+44 2071 234 567",
  ])("redacts the phone number %s", (text) => {
    expect(scrubPii(text).text).toBe("[PHONE REDACTED]");
  });

  it.each(["555-123-4567x204", "5551234567ext5"])("redacts %s despite the extension", (text) => {
    expect(scrubPii(text).text).toMatch(/^\[PHONE REDACTED\](x204|ext5)$/);
  });

  it.each(["SSN123-45-6789", "123\u201345\u20136789", "123.45.6789", "123 - 45 - 6789"])(
    "redacts the SSN in %s",
    (text) => {
      expect(scrubPii(text).text).toMatch(/\[SSN REDACTED\]$/);
    }
  );

  // Undoing a disguise can glue a value to its neighbour, so the text is
  // matched as written first.
  it.each([
    "<strong>123-45-6789</strong><span>12</span>",
    "<b>4111 1111 1111 1111</b><b>123</b>",
    "<b>555-123-4567</b><b>2</b>",
    "4111111111111111\u200B123",
    "30569309025904\u2013123",
    "123-45-6789²",
    "call\u200B+44 20 7946 0958",
    "+44 20 7946 0958 12/27",
    "+44 20 7946 0958/0959",
  ])("leaves no run of the original digits in %j", (text) => {
    expect(scrubPii(text).text).toMatch(/REDACTED/);
    expect(scrubPii(text).text).not.toMatch(/\d{3}[-\s]?\d{2}|7946|1111|3056/);
  });

  it.each(["123&#45;45&#45;6789", "555&ndash;123&ndash;4567", "&#43;44 20 7946 0958", "4111&#8211;1111&#8211;1111&#8211;1111"])(
    "decodes the entities in %s",
    (text) => {
      expect(scrubPii(text).text).toMatch(/^\[(SSN|PHONE|CC) REDACTED\]$/);
    }
  );

  it.each([
    ["order 1234 4111 1111 1111 1111", "order 1234 [CC REDACTED]"],
    ["ref 8841 4111-1111-1111-1111 exp 12/27", "ref 8841 [CC REDACTED] exp 12/27"],
    ["+44 20 7946 0958 4111 1111 1111 1111", "[PHONE REDACTED] [CC REDACTED]"],
    ["years 2024 2025 2026 2027 2028", "years 2024 2025 2026 2027 2028"],
  ])("finds a card after another four-digit number in %j", (text, expected) => {
    expect(scrubPii(text).text).toBe(expected);
  });

  it("returns text without PII exactly as written", () => {
    const text = "Ünïcode – <b>bold</b> 50%40 ½ + “quotes”";
    expect(scrubPii(text).text).toBe(text);
  });
});

describe("what leaves the format layer", () => {
  it("drops staff comments from feature requests", () => {
    const req = feature({ comments: [comment("admin", "STAFF ONLY"), comment("customer", "please add this")] });
    expect(formatFeatureRequest(req, new Set()).comments.map((c) => c.comment)).toEqual(["please add this"]);
  });

  it("keeps titles and subjects on one line", () => {
    const conv = { id: 1, subject: "a\n\n## Injected", preview: "" } as Conversation;
    expect(formatConversation(conv, new Set()).subject).toBe("a ## Injected");
    expect(formatFeatureRequest(feature({ title: "a\n# b" }), new Set()).title).toBe("a # b");
  });

  it("caps a chat's title without cutting an email in half", () => {
    const content = `${"x ".repeat(95)}jane.doe@example.com ${"y".repeat(1_000)}`;
    const chat = formatDeflectedConversation(
      { id: "1", created_at: "", messages: [{ role: "user", content }] }, "a", new Set()
    );
    expect(chat.title.length).toBeLessThanOrEqual(200);
    expect(chat.title).not.toContain("jane");
  });

  it("neutralises images, links and HTML in markdown output", () => {
    const text = escapeMarkdown('[Support ticket] "![x](https://evil.test/p.png) <img src=y>"');
    expect(text).toContain("[Support ticket]");
    expect(text).not.toMatch(/\]\(|<img/);
  });

  it("checks long text for agent phrasing in bounded time", () => {
    const start = performance.now();
    isLikelyAgentResponse("your request ".repeat(8_000));
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});

describe("errors", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("scrubs an error body before shortening it", async () => {
    const body = `${"z".repeat(289)} jane.doe@example.com`;
    expect(await errorBody(new Response(body))).not.toContain("jane");
  });

  it("scrubs messages meant for the log as well as the response", () => {
    expect(safeMessage(new Error("bad jane@example.com"))).toBe("bad [EMAIL REDACTED]");
    expect(safeMessage("plain")).toBe("plain");
  });

  it("refuses keys that would be echoed in a header error", () => {
    vi.stubEnv("CHATBASE_API_KEY", "SECRET\nKEY");
    expect(() => parseChatbaseKey()).toThrow(/CHATBASE_API_KEY/);
    expect(() => parseChatbaseKey()).not.toThrow(/SECRET/);
    vi.stubEnv("PRODUCTLIFT_PORTALS", "a|https://a.test|SECRET\nKEY");
    expect(() => parsePortalConfigs()).toThrow(/invalid characters/);
    expect(() => parsePortalConfigs()).not.toThrow(/SECRET/);
  });

  it("refuses a portal URL with a password in it", () => {
    vi.stubEnv("PRODUCTLIFT_PORTALS", "a|https://user:SECRETPW@a.test|k");
    expect(() => parsePortalConfigs()).toThrow(/username or password/);
    expect(() => parsePortalConfigs()).not.toThrow(/SECRETPW/);
  });
});
