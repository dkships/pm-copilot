/**
 * Shared request layer for the API clients: timeout, bounded retries for
 * rate limits, server errors and dropped connections, and safe error text.
 * Each client keeps its own auth handling and pagination.
 */

import { scrubPii } from "./pii-scrubber.js";

const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR = 500;
const MAX_429_RETRIES = 3;
const MAX_TRANSIENT_RETRIES = 2;
const TRANSIENT_BACKOFF_MS = 2_000;
// Error bodies end up in tool warnings; a proxy's HTML error page can be huge.
const MAX_ERROR_BODY_CHARS = 300;

export interface RequestPolicy {
  /** Names the source in errors, e.g. `HelpScout`. */
  service: string;
  /** The API path, for error messages. */
  path: string;
  timeoutMs: number;
  /** First wait after a 429 that doesn't say how long; doubles each retry. */
  rateLimitBackoffMs: number;
  /** A longer requested wait fails fast instead of hanging the tool call. */
  maxRetryWaitMs: number;
  /** Runs before every attempt, e.g. a client-side rate limiter. */
  beforeAttempt?: () => Promise<void>;
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Retry-After is either seconds or an HTTP date. Null means no usable value. */
function retryAfterMs(headers: Headers): number | null {
  // HelpScout sends X-RateLimit-Retry-After instead of the standard header:
  // https://developer.helpscout.com/mailbox-api/overview/rate-limiting/
  const header = headers.get("x-ratelimit-retry-after") ?? headers.get("retry-after");
  if (!header) {
    return null;
  }

  const seconds = Number(header);
  const waitMs = Number.isNaN(seconds) ? Date.parse(header) - Date.now() : seconds * 1000;
  return waitMs > 0 ? waitMs : null;
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

/**
 * Fetch with retries. Returns the response for any status the caller should
 * judge (including a 5xx that outlasted its retries); throws when a rate limit
 * won't clear or the network stays down. Timeouts are not retried: one has
 * already used most of an MCP client's 60s budget.
 */
export async function request(
  url: string,
  init: RequestInit,
  policy: RequestPolicy
): Promise<Response> {
  let rateLimited = 0;
  let transient = 0;

  while (true) {
    await policy.beforeAttempt?.();

    let res: Response;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(policy.timeoutMs) });
    } catch (error) {
      if (isTimeout(error) || transient >= MAX_TRANSIENT_RETRIES) {
        throw error;
      }
      await sleep(TRANSIENT_BACKOFF_MS * 2 ** transient++);
      continue;
    }

    if (res.status === HTTP_TOO_MANY_REQUESTS) {
      if (rateLimited >= MAX_429_RETRIES) {
        throw new Error(
          `${policy.service} rate limit exceeded on ${policy.path} after ${MAX_429_RETRIES} retries (429)`
        );
      }
      const waitMs = retryAfterMs(res.headers) ?? policy.rateLimitBackoffMs * 2 ** rateLimited;
      if (waitMs > policy.maxRetryWaitMs) {
        throw new Error(
          `${policy.service} rate limit on ${policy.path}: asked to wait ${Math.round(waitMs / 1000)}s`
        );
      }
      rateLimited++;
      await sleep(waitMs);
      continue;
    }

    if (res.status >= HTTP_SERVER_ERROR && transient < MAX_TRANSIENT_RETRIES) {
      await sleep(TRANSIENT_BACKOFF_MS * 2 ** transient++);
      continue;
    }

    return res;
  }
}

/**
 * An API key can go in a header only as printable ASCII. fetch's own error
 * quotes the whole value, so check first and name the variable instead.
 */
export function assertHeaderSafe(key: string, variable: string): void {
  if (!/^[\x21-\x7E]+$/.test(key)) {
    throw new Error(`The API key in ${variable} contains spaces, line breaks or other invalid characters`);
  }
}

/**
 * The response body, for use in an error message. Scrubbed before it is
 * shortened: a cut through an email or phone number would hide it from the
 * scrubber.
 */
export async function errorBody(res: Response): Promise<string> {
  const text = scrubPii((await res.text()).trim()).text;
  return text.length > MAX_ERROR_BODY_CHARS ? `${text.slice(0, MAX_ERROR_BODY_CHARS)}…` : text;
}
