import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatbaseClient, parseAgentConfigs } from "./chatbase.js";
import { HelpScoutClient } from "./helpscout.js";
import { ProductLiftClient, parsePortalConfigs } from "./productlift.js";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const token = () => json({ access_token: "t", expires_in: 3600 });
const isToken = (url: string) => url.endsWith("/oauth2/token");

const post = (id: string) => ({
  id, title: id, description: "", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
});
const postsPage = () => json({ data: [post("a")], hasMore: false, total: 1, skip: 0, limit: 10 });
const chat = (id: string) => ({ id, created_at: new Date().toISOString() });

const portal = () => new ProductLiftClient({ name: "p", baseUrl: "https://p.test", apiKey: "k" });
const agent = () => new ChatbaseClient("k", { name: "a", agentId: "1" });
const helpscout = () => new HelpScoutClient("id", "secret");

/** Serve non-token requests from a queue of response factories; a factory may throw. */
function stubQueue(queue: Array<() => Response>) {
  const urls: URL[] = [];
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = String(input);
    if (isToken(url)) {
      return token();
    }
    urls.push(new URL(url));
    const next = queue.shift();
    if (!next) {
      throw new Error("unexpected extra request");
    }
    return next();
  });
  return urls;
}

const networkError = (): Response => {
  throw new TypeError("fetch failed");
};

async function settle<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  await vi.runAllTimersAsync();
  return promise;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("HelpScout v3 conversation list", () => {
  const page = (ids: number[], cursor?: string) =>
    json({
      _embedded: { conversations: ids.map((id) => ({ id })) },
      _links: cursor
        ? { next: { href: `https://evil.test/v3/conversations?cursor=${encodeURIComponent(cursor)}` } }
        : {},
    });

  it("follows cursors on its own host, with only parameters v3 accepts", async () => {
    const urls = stubQueue([() => page([1], "a=="), () => page([2])]);
    const result = await settle(helpscout().fetchConversations({ timeframeDays: 30, mailboxId: "9" }));

    expect(result.map((c) => c.id)).toEqual([1, 2]);
    expect(urls.map((u) => u.origin + u.pathname)).toEqual([
      "https://api.helpscout.net/v3/conversations",
      "https://api.helpscout.net/v3/conversations",
    ]);
    expect([...(urls[0]?.searchParams.keys() ?? [])].sort()).toEqual(["createdSince", "inboxId", "status"]);
    expect(urls[1]?.searchParams.get("cursor")).toBe("a==");
  });

  it("keeps a raw + in a cursor", async () => {
    const raw = () =>
      json({ _embedded: { conversations: [] }, _links: { next: { href: "/v3/conversations?cursor=eyJ+a/b==" } } });
    const urls = stubQueue([raw, () => page([2])]);
    await settle(helpscout().fetchConversations({ timeframeDays: 30 }));
    expect(urls[1]?.searchParams.get("cursor")).toBe("eyJ+a/b==");
  });

  it("leaves spam out of the signal", async () => {
    const urls = stubQueue([() => page([1])]);
    await settle(helpscout().fetchConversations({ timeframeDays: 30 }));
    expect(urls[0]?.searchParams.get("status")).toBe("active,pending,closed");
  });

  it("fails instead of looping when a cursor repeats", async () => {
    stubQueue([() => page([1], "a"), () => page([2], "a"), () => page([3], "a")]);
    await expect(settle(helpscout().fetchConversations({ timeframeDays: 30 }))).rejects.toThrow(/cursor/);
  });

  it("fails when a next link carries no cursor, rather than returning a partial list", async () => {
    stubQueue([
      () => json({ _embedded: { conversations: [] }, _links: { next: { href: "/v3/conversations?page=2" } } }),
    ]);
    await expect(settle(helpscout().fetchConversations({ timeframeDays: 30 }))).rejects.toThrow(/cursor/);
  });

  it("rejects a 200 that is not a conversation list", async () => {
    stubQueue([() => json({ message: "oops" })]);
    await expect(settle(helpscout().fetchConversations({ timeframeDays: 30 }))).rejects.toThrow(/malformed/);
  });
});

describe("transient failures", () => {
  it("ProductLift retries a 502", async () => {
    stubQueue([() => new Response("bad", { status: 502 }), postsPage]);
    await expect(settle(portal().fetchPosts())).resolves.toHaveLength(1);
  });

  it("ProductLift retries a dropped connection", async () => {
    stubQueue([networkError, postsPage]);
    await expect(settle(portal().fetchPosts())).resolves.toHaveLength(1);
  });

  it("Chatbase retries a dropped connection", async () => {
    stubQueue([networkError, () => json({ data: [chat("1")] })]);
    await expect(settle(agent().fetchConversations(30))).resolves.toHaveLength(1);
  });

  it("does not retry a request timeout", async () => {
    const urls = stubQueue([
      () => {
        throw new DOMException("timed out", "TimeoutError");
      },
      postsPage,
    ]);
    await expect(settle(portal().fetchPosts())).rejects.toThrow(/timed out/);
    expect(urls).toHaveLength(1);
  });

  it("HelpScout retries a 503 from the token endpoint", async () => {
    let tokenCalls = 0;
    vi.stubGlobal("fetch", async (input: string | URL) => {
      if (isToken(String(input))) {
        return ++tokenCalls === 1 ? new Response("busy", { status: 503 }) : token();
      }
      return json({ _embedded: { mailboxes: [{ id: 1, name: "Support" }] }, page: { totalPages: 1 } });
    });
    await expect(settle(helpscout().fetchMailboxes())).resolves.toHaveLength(1);
  });

  it("honours Retry-After given as an HTTP date", async () => {
    const start = Date.now();
    const retryAfter = new Date(start + 20_000).toUTCString();
    stubQueue([() => new Response("", { status: 429, headers: { "Retry-After": retryAfter } }), postsPage]);
    await settle(portal().fetchPosts());
    expect(Date.now() - start).toBeGreaterThanOrEqual(19_000);
  });

  it("caps the error body quoted in a message", async () => {
    stubQueue([() => new Response("x".repeat(200_000), { status: 400 })]);
    const error = await settle(portal().fetchPosts()).catch((e: Error) => e);
    expect((error as Error).message.length).toBeLessThan(600);
  });
});

describe("complete, single-counted data", () => {
  it("Chatbase rejects a 200 without a data array", async () => {
    stubQueue([() => json({ message: "Internal error" })]);
    await expect(settle(agent().fetchConversations(30))).rejects.toThrow(/malformed/);
  });

  it("Chatbase counts a chat once when paging shifts", async () => {
    const first = Array.from({ length: 50 }, (_, i) => chat(String(i)));
    stubQueue([() => json({ data: first }), () => json({ data: [chat("49"), chat("50")] })]);
    await expect(settle(agent().fetchConversations(30))).resolves.toHaveLength(51);
  });

  it("concurrent ProductLift callers share one download", async () => {
    const urls = stubQueue([postsPage]);
    const client = portal();
    await settle(Promise.all([client.fetchPosts(), client.fetchPosts()]));
    expect(urls).toHaveLength(1);
  });

  it("a failed shared download is not remembered", async () => {
    stubQueue([() => new Response("no", { status: 400 }), postsPage]);
    const client = portal();
    await expect(settle(client.fetchPosts())).rejects.toThrow(/400/);
    await expect(settle(client.fetchPosts())).resolves.toHaveLength(1);
  });
});

describe("forgiving config parsing", () => {
  it("ignores a trailing comma and extra slashes in PRODUCTLIFT_PORTALS", () => {
    vi.stubEnv("PRODUCTLIFT_PORTALS", "a|https://a.test//|k,");
    expect(parsePortalConfigs()).toEqual([{ name: "a", baseUrl: "https://a.test", apiKey: "k" }]);
  });

  it("trims single-portal values and defaults a blank name", () => {
    vi.stubEnv("PRODUCTLIFT_PORTALS", "");
    vi.stubEnv("PRODUCTLIFT_PORTAL_URL", " https://a.test/ ");
    vi.stubEnv("PRODUCTLIFT_API_KEY", " k ");
    vi.stubEnv("PRODUCTLIFT_PORTAL_NAME", "");
    expect(parsePortalConfigs()).toEqual([{ name: "default", baseUrl: "https://a.test", apiKey: "k" }]);
  });

  it.each(["a.test", "http://a.test"])("rejects %s, naming the problem but not the key", (url) => {
    vi.stubEnv("PRODUCTLIFT_PORTALS", `a|${url}|secret-key`);
    expect(() => parsePortalConfigs()).toThrow(/https:\/\//);
    expect(() => parsePortalConfigs()).not.toThrow(/secret-key/);
  });

  it("reports a half-configured single portal", () => {
    vi.stubEnv("PRODUCTLIFT_PORTALS", "");
    vi.stubEnv("PRODUCTLIFT_PORTAL_URL", "https://a.test");
    vi.stubEnv("PRODUCTLIFT_API_KEY", "");
    expect(() => parsePortalConfigs()).toThrow(/PRODUCTLIFT_API_KEY is missing/);
  });

  it("drops a repeated Chatbase agent", () => {
    vi.stubEnv("CHATBASE_AGENTS", "a|1,a|1,b|2");
    expect(parseAgentConfigs()).toHaveLength(2);
  });
});
