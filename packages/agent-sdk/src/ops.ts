/**
 * The boundary between an agent and the world. Every `ctx` call becomes one `Op`: a plain JSON-serialisable message handed to a `Backend`. The platform's
 * backend does the real work; a test backend answers from recorded fixtures; a future sandbox backend forwards the message over a channel. The agent's code
 * is the same in all three, which is what lets uploaded agents run in a sandbox later.
 */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export type Op =
  /** A JSON-RPC read. `method` is already checked against the allowlist; the backend checks it again. */
  | { op: "rpc.request"; chainId: number; method: string; params: Json[] }
  /**
   * An HTTP request through the platform's safeFetch (https only, SSRF protection, size and time caps). A plain GET carries only `url` and `accept`;
   * a POST may carry a body, and either may carry the agent's own headers (checked by `fetchRequestProblem`, on both sides).
   */
  | { op: "fetch"; url: string; accept: "text" | "json" | "any"; method?: FetchMethod; body?: string; contentType?: FetchContentType; headers?: Record<string, string> }
  /** One model call. The platform composes the guardrails and the owner's prompt around `user`, applies the instance's model and strips advice from the answer. */
  /** With `json`, the answer must be ONE JSON object: the platform asks for it, parses it, runs the advice filter over each string inside it (the structure stays) and returns it as `text`. */
  | { op: "llm.complete"; system?: string; user: string; maxOutputTokens?: number; json?: boolean }
  | { op: "cache.get"; key: string }
  | { op: "cache.set"; key: string; value: Json; ttlSeconds: number }
  /** The instance's lasting key-value store (`permissions.store`): checked by `storeOpProblem` on both sides. `set` without a TTL keeps the value until it is deleted. */
  | { op: "store.get"; key: string }
  | { op: "store.set"; key: string; value: Json; ttlSeconds?: number }
  | { op: "store.delete"; key: string }
  | { op: "store.list"; prefix?: string; limit?: number }
  | { op: "log"; level: "info" | "warn"; message: string; data?: Json };

export interface FetchResult {
  status: number;
  finalUrl: string;
  /** The media type without parameters, lower case ("text/html"). */
  contentType: string;
  /** The body decoded as UTF-8. */
  text: string;
  /** The platform cut the body at its size cap. */
  truncated: boolean;
}

export interface LlmResult {
  /** The answer, ALREADY stripped of advice-like sentences by the platform. */
  text: string;
  inputTokens: number;
  outputTokens: number;
  /** How many sentences the advice filter removed. */
  droppedSentences: number;
  model: string;
}

/** Whatever carries the ops out. Results are JSON; errors are thrown. */
export interface Backend {
  call(op: Op, signal?: AbortSignal): Promise<unknown>;
}

/** The most one run may do, per kind (a runaway agent stops here, whatever it was written to do). */
export interface CallLimits {
  rpc: number;
  fetch: number;
  llm: number;
  cache: number;
  log: number;
  /** Calls of `ctx.store` (get, set, delete and list together). */
  store: number;
}

export const DEFAULT_LIMITS: CallLimits = { rpc: 600, fetch: 20, llm: 4, cache: 200, log: 50, store: 100 };

/** What the lasting store of one instance holds, and what one call may carry. The platform enforces the same numbers. */
export const STORE_LIMITS = { maxKeyChars: 200, maxValueBytes: 16_000, maxKeys: 1_000, maxTotalBytes: 1_000_000, minTtlSeconds: 60, maxTtlSeconds: 31_536_000, maxList: 100 } as const;

const STORE_KEY = /^[\x21-\x7e][\x20-\x7e]*$/;
const byteLength = (s: string) => new TextEncoder().encode(s).length;
/** The bytes a stored value counts for (its JSON). */
export const storeValueBytes = (value: Json): number => byteLength(JSON.stringify(value));

/** What is wrong with a store op, or null. Checked by the SDK before it sends and by the platform before it acts. A too-large value says "limit". */
export function storeOpProblem(op: Op): { kind: "limit" | "permission"; message: string } | null {
  const keyProblem = (key: unknown, what = "key") =>
    typeof key !== "string" || key.length === 0 || key.length > STORE_LIMITS.maxKeyChars || !STORE_KEY.test(key) ? `a store ${what} is 1 to ${STORE_LIMITS.maxKeyChars} printable characters` : null;
  switch (op.op) {
    case "store.get":
    case "store.delete": {
      const p = keyProblem(op.key);
      return p ? { kind: "permission", message: p } : null;
    }
    case "store.set": {
      const p = keyProblem(op.key);
      if (p) return { kind: "permission", message: p };
      let json: string | undefined;
      try {
        json = JSON.stringify(op.value);
      } catch {
        json = undefined;
      }
      if (json === undefined) return { kind: "permission", message: "a stored value must be JSON" };
      if (byteLength(json) > STORE_LIMITS.maxValueBytes) return { kind: "limit", message: `a stored value is at most ${STORE_LIMITS.maxValueBytes} bytes of JSON` };
      if (op.ttlSeconds !== undefined && (!Number.isInteger(op.ttlSeconds) || op.ttlSeconds < STORE_LIMITS.minTtlSeconds || op.ttlSeconds > STORE_LIMITS.maxTtlSeconds)) {
        return { kind: "permission", message: `ttlSeconds is a whole number from ${STORE_LIMITS.minTtlSeconds} to ${STORE_LIMITS.maxTtlSeconds}` };
      }
      return null;
    }
    case "store.list": {
      if (op.prefix !== undefined && op.prefix !== "") {
        const p = keyProblem(op.prefix, "prefix");
        if (p) return { kind: "permission", message: p };
      }
      if (op.limit !== undefined && (!Number.isInteger(op.limit) || op.limit < 1 || op.limit > STORE_LIMITS.maxList)) return { kind: "permission", message: `limit is 1 to ${STORE_LIMITS.maxList}` };
      return null;
    }
    default:
      return null;
  }
}

export type FetchMethod = "GET" | "POST";
export type FetchContentType = "json" | "form" | "text";
export const FETCH_METHODS: readonly FetchMethod[] = ["GET", "POST"];
export const FETCH_CONTENT_TYPES: Record<FetchContentType, string> = { json: "application/json", form: "application/x-www-form-urlencoded", text: "text/plain; charset=utf-8" };

/** What one request of an agent may carry (the platform's safeFetch caps the body at the same size). */
export const FETCH_LIMITS = { maxBodyBytes: 16_000, maxHeaders: 10, maxHeaderValueChars: 1_000, maxHeaderBytes: 4_000 } as const;

/**
 * Headers an agent may never set: the platform sets them itself (host, length, type, accept, encoding, agent), or they change how the connection works,
 * or they carry a browser's state. The type of a body is chosen with `contentType`.
 */
const FORBIDDEN_HEADERS = new Set(["host", "content-length", "content-type", "transfer-encoding", "connection", "accept", "accept-encoding", "user-agent", "te", "upgrade", "expect", "keep-alive", "trailer", "cookie", "forwarded", "via", "origin", "referer"]);
const FORBIDDEN_PREFIXES = ["proxy-", "sec-", "x-forwarded-"];
const TOKEN = /^[!#$%&'*+.^_`|~0-9a-z-]+$/;

/** Why a header name may not be set by an agent, or undefined when it may. Names are compared in lower case. */
export function forbiddenHeader(name: string): string | undefined {
  const n = name.toLowerCase();
  if (!TOKEN.test(n)) return `"${name}" is not a valid header name`;
  if (FORBIDDEN_HEADERS.has(n) || FORBIDDEN_PREFIXES.some((p) => n.startsWith(p))) return `the header "${n}" is set by the platform, not by an agent`;
  return undefined;
}

const bytes = (s: string) => new TextEncoder().encode(s).length;

/**
 * Everything about the shape of a fetch request that can be checked without the network. The SDK checks it before an op leaves the agent, and the
 * platform checks it AGAIN on what arrives (an op from a sandbox can be anything). Returns the reason it is refused, or undefined.
 */
export function fetchRequestProblem(r: { method?: unknown; body?: unknown; contentType?: unknown; headers?: unknown }): string | undefined {
  const method = r.method ?? "GET";
  if (typeof method !== "string" || !FETCH_METHODS.includes(method as FetchMethod)) return "ctx.fetch only sends GET or POST";
  if (r.body !== undefined) {
    if (typeof r.body !== "string") return "the body of a request is a string";
    if (method !== "POST") return "only a POST has a body";
    if (bytes(r.body) > FETCH_LIMITS.maxBodyBytes) return `the body of a request is at most ${FETCH_LIMITS.maxBodyBytes} bytes`;
  }
  if (r.contentType !== undefined) {
    if (typeof r.contentType !== "string" || !Object.hasOwn(FETCH_CONTENT_TYPES, r.contentType)) return 'contentType is "json", "form" or "text"';
    if (r.body === undefined) return "contentType needs a body";
  }
  if (r.headers !== undefined) {
    if (r.headers === null || typeof r.headers !== "object" || Array.isArray(r.headers)) return "headers are an object of names and values";
    const entries = Object.entries(r.headers as Record<string, unknown>);
    if (entries.length > FETCH_LIMITS.maxHeaders) return `a request carries at most ${FETCH_LIMITS.maxHeaders} headers of the agent's`;
    const seen = new Set<string>();
    let total = 0;
    for (const [name, value] of entries) {
      const bad = forbiddenHeader(name);
      if (bad) return bad;
      if (seen.has(name.toLowerCase())) return `the header "${name}" is given twice`;
      seen.add(name.toLowerCase());
      if (typeof value !== "string") return `the header "${name}" must be a string`;
      if (value.length > FETCH_LIMITS.maxHeaderValueChars) return `a header value is at most ${FETCH_LIMITS.maxHeaderValueChars} characters`;
      // printable ASCII only: no line break or NUL (a second header or request smuggled in), nothing a server could read two ways
      if (/[^\t\x20-\x7e]/.test(value)) return `the header "${name}" has a character that is not allowed`;
      total += bytes(name) + bytes(value);
    }
    if (total > FETCH_LIMITS.maxHeaderBytes) return `the agent's headers are at most ${FETCH_LIMITS.maxHeaderBytes} bytes together`;
  }
  return undefined;
}
