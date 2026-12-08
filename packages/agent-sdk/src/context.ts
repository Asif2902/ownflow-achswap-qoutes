import { createPublicClient, custom, type Chain, type PublicClient } from "viem";
import { LimitError, PermissionError, TimeoutError } from "./errors.js";
import { DEFAULT_LIMITS, fetchRequestProblem, FETCH_LIMITS, storeOpProblem, type Backend, type CallLimits, type FetchContentType, type FetchMethod, type FetchResult, type Json, type LlmResult, type Op as AgentOp } from "./ops.js";
import { hostAllowed, providerOfHost, providerUrlProblem, RPC_READ_METHODS, SUPPORTED_CHAINS, type Permissions } from "./permissions.js";

/**
 * `ctx`: the ONLY way an agent reaches the outside. It is built per run from the agent's declared permissions and a backend. Calling anything that was not
 * declared throws a PermissionError (before the backend is ever asked); every kind of call has a ceiling per run; every call stops when the run's time is up.
 * The agent never sees a URL of ours, a key, the environment or a raw `fetch`.
 */
/** The options of `ctx.fetch`. */
export interface FetchInit {
  /** What the answer may be: "text" (pages, the default), "json", or "any". */
  accept?: "text" | "json" | "any";
  method?: FetchMethod;
  /** A POST's body as JSON (sent as application/json). Not together with `body`. */
  json?: Json;
  /** A POST's body as a string; its type is `contentType` (default "json"). */
  body?: string;
  contentType?: FetchContentType;
  /** The agent's own headers, such as `authorization` or `x-api-version`. */
  headers?: Record<string, string>;
}

export interface AgentContext<Op = unknown, Rs = unknown> {
  /** The owner's choices for the agent's own knobs (already validated against the agent's `options` schema). */
  readonly options: Op;
  /** The owner's data for this instance (a glossary, token addresses, URLs, notes), validated and size capped. */
  readonly resources: Rs;
  /** Aborted when `timeoutMs` has passed. Pass it on if you start long work of your own. */
  readonly signal: AbortSignal;
  /** A read-only viem client for a declared chain. Writes are impossible: the transport only carries read methods. */
  rpc(chainId: number): PublicClient;
  /**
   * A request to a public https host through the platform's safeFetch; the host must be declared in `permissions.fetch`. GET by default; a POST may send
   * `json` (any JSON value) or `body` (a string, with `contentType` "json", "form" or "text"). `headers` are the agent's own (at most 10; the platform's
   * own, such as host, content-type, accept and user-agent, cannot be set). A POST, or a request with headers, never follows a redirect.
   */
  fetch(url: string, init?: FetchInit): Promise<FetchResult>;
  /** The platform's language model; only if `permissions.llm` is declared. The answer comes back already stripped of advice. */
  llm: { complete(req: { system?: string; user: string; maxOutputTokens?: number; /** The answer must be one JSON object: `text` is that object as JSON, advice-filtered string by string. */ json?: boolean }): Promise<LlmResult> };
  /** Small per-instance cache (JSON values, TTL). */
  cache: { get<T extends Json = Json>(key: string): Promise<T | undefined>; set(key: string, value: Json, ttlSeconds?: number): Promise<void> };
  /** Bounded logging into the run record (never stdout). */
  log: { info(message: string, data?: Json): void; warn(message: string, data?: Json): void };
  /**
   * The instance's lasting key-value store (`permissions.store`): values are JSON (at most 16,000 bytes each; 1,000 keys and 1 MB per instance) and stay
   * until deleted or until their optional TTL ends. Every caller of the instance shares it: never keep one caller's private data here.
   */
  store: {
    get<T extends Json = Json>(key: string): Promise<T | undefined>;
    set(key: string, value: Json, opts?: { ttlSeconds?: number }): Promise<void>;
    delete(key: string): Promise<void>;
    /** Keys (sorted, at most `limit`, 100 by default), optionally only those starting with `prefix`. */
    list(opts?: { prefix?: string; limit?: number }): Promise<string[]>;
  };
  now(): Date;
  /**
   * The values the owner typed in for the agent's declared secrets (undefined when an optional one is not set). Your code may use them, for example in a
   * header; the platform refuses a request that carries one to a host its declaration does not name, and keeps them out of answers, logs, models and the cache.
   */
  readonly secrets: Readonly<Record<string, string | undefined>>;
}

export interface CreateContextOptions<Op, Rs> {
  permissions: Permissions;
  backend: Backend;
  options: Op;
  resources: Rs;
  /** Aborted by the runner when the run's time is up. */
  signal?: AbortSignal;
  now?: () => Date;
  limits?: Partial<CallLimits>;
  /** The secrets' values for this run (only declared names). */
  secrets?: Readonly<Record<string, string | undefined>>;
}

const MAX_CACHE_KEY = 200;
const MAX_CACHE_VALUE_CHARS = 64_000;
const MAX_LOG_CHARS = 500;
const DEFAULT_CACHE_TTL = 60;
const MAX_CACHE_TTL = 86_400;

const viemChain = (chainId: number): Chain => {
  const info = SUPPORTED_CHAINS[chainId]!;
  return {
    id: chainId,
    name: info.name,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [] } },
    contracts: { multicall3: { address: info.multicall3 } },
  };
};

export function createContext<Op, Rs>(opts: CreateContextOptions<Op, Rs>): AgentContext<Op, Rs> {
  const { permissions, backend } = opts;
  const limits: CallLimits = { ...DEFAULT_LIMITS, ...opts.limits };
  const used = { rpc: 0, fetch: 0, llm: 0, cache: 0, log: 0, store: 0 };
  const signal = opts.signal ?? new AbortController().signal;
  const clock = opts.now ?? (() => new Date());

  const spend = (kind: keyof CallLimits) => {
    if (signal.aborted) throw new TimeoutError();
    if (++used[kind] > limits[kind]) throw new LimitError(`the agent made more than ${limits[kind]} ${kind} calls in one run`);
  };

  const clients = new Map<number, PublicClient>();
  const rpc = (chainId: number): PublicClient => {
    if (!permissions.rpc.includes(chainId)) throw new PermissionError(`this agent did not declare chain ${chainId} in permissions.rpc`);
    let client = clients.get(chainId);
    if (!client) {
      client = createPublicClient({
        chain: viemChain(chainId),
        transport: custom({
          request: async ({ method, params }: { method: string; params?: unknown }) => {
            if (!RPC_READ_METHODS.has(method)) throw new PermissionError(`the RPC method ${method} is not allowed for agents (read methods only)`);
            spend("rpc");
            return backend.call({ op: "rpc.request", chainId, method, params: (Array.isArray(params) ? params : []) as Json[] }, signal);
          },
        }, { retryCount: 0 }), // a refused or limited call must not be retried
      }) as PublicClient;
      clients.set(chainId, client);
    }
    return client;
  };

  const fetchPage: AgentContext<Op, Rs>["fetch"] = async (url, init) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new PermissionError("ctx.fetch needs an absolute https URL");
    }
    if (parsed.protocol !== "https:") throw new PermissionError("ctx.fetch only calls https URLs");
    // a provider's address has its own rules, whatever `permissions.fetch` says: it is declared as a provider, and only fixed paths exist
    // the request's shape: method, body and headers
    if (init?.json !== undefined && init.body !== undefined) throw new PermissionError("ctx.fetch takes json or body, not both");
    let body: string | undefined = init?.body;
    let contentType: FetchContentType | undefined = init?.contentType;
    if (init?.json !== undefined) {
      if (contentType !== undefined && contentType !== "json") throw new PermissionError('a json body is sent as contentType "json"');
      body = JSON.stringify(init.json); // throws on a bigint: bodies must be JSON
      contentType = "json";
    } else if (body !== undefined) contentType ??= "json";
    const method: FetchMethod = init?.method ?? (body === undefined ? "GET" : "POST");
    const headers = init?.headers && Object.keys(init.headers).length > 0 ? { ...init.headers } : undefined;
    if (body !== undefined && new TextEncoder().encode(body).length > FETCH_LIMITS.maxBodyBytes) throw new LimitError(`the body of a request is at most ${FETCH_LIMITS.maxBodyBytes} bytes`);
    const problem = fetchRequestProblem({ method, body, contentType, headers });
    if (problem) throw new PermissionError(problem);
    const plain = method === "GET" && headers === undefined;

    const provider = providerOfHost(parsed.hostname);
    if (provider && permissions.providers?.includes(provider)) {
      const urlProblem = providerUrlProblem(parsed);
      if (urlProblem) throw new PermissionError(urlProblem);
      if (!plain) throw new PermissionError("a data provider is called with a plain GET: the platform adds its key");
    } else {
      if (permissions.fetch !== "any-public" && permissions.fetch.length === 0) throw new PermissionError("this agent did not declare any host in permissions.fetch");
      if (!hostAllowed(parsed.hostname, permissions.fetch)) throw new PermissionError(`this agent did not declare the host ${parsed.hostname} in permissions.fetch`);
      // an agent that may reach ANY page (a URL its user chose) only reads it: it never posts to it or sends headers of its own
      if (permissions.fetch === "any-public" && !plain) throw new PermissionError('an agent with permissions.fetch "any-public" only sends plain GET requests');
    }
    spend("fetch");
    const op = plain
      ? { op: "fetch" as const, url: parsed.toString(), accept: init?.accept ?? "text" }
      : { op: "fetch" as const, url: parsed.toString(), accept: init?.accept ?? "text", method, ...(body === undefined ? {} : { body, contentType }), ...(headers ? { headers } : {}) };
    return (await backend.call(op, signal)) as FetchResult;
  };

  const llm: AgentContext<Op, Rs>["llm"] = {
    async complete(req) {
      if (!permissions.llm) throw new PermissionError("this agent did not declare permissions.llm");
      if ((req.system?.length ?? 0) + req.user.length > permissions.llm.maxInputChars) throw new LimitError(`the model input is longer than the ${permissions.llm.maxInputChars} characters this agent declared`);
      spend("llm");
      return (await backend.call({ op: "llm.complete", ...(req.system === undefined ? {} : { system: req.system }), user: req.user, ...(req.maxOutputTokens === undefined ? {} : { maxOutputTokens: req.maxOutputTokens }), ...(req.json ? { json: true } : {}) }, signal)) as LlmResult;
    },
  };

  const cache: AgentContext<Op, Rs>["cache"] = {
    async get<T extends Json = Json>(key: string) {
      if (key.length === 0 || key.length > MAX_CACHE_KEY) throw new LimitError(`a cache key is 1 to ${MAX_CACHE_KEY} characters`);
      spend("cache");
      return (await backend.call({ op: "cache.get", key }, signal)) as T | undefined;
    },
    async set(key, value, ttlSeconds = DEFAULT_CACHE_TTL) {
      if (key.length === 0 || key.length > MAX_CACHE_KEY) throw new LimitError(`a cache key is 1 to ${MAX_CACHE_KEY} characters`);
      const text = JSON.stringify(value); // throws on a bigint: values must be JSON
      if (text === undefined || text.length > MAX_CACHE_VALUE_CHARS) throw new LimitError(`a cached value is at most ${MAX_CACHE_VALUE_CHARS} characters of JSON`);
      spend("cache");
      await backend.call({ op: "cache.set", key, value, ttlSeconds: Math.max(1, Math.min(MAX_CACHE_TTL, Math.floor(ttlSeconds))) }, signal);
    },
  };

  const storeCall = async (op: AgentOp) => {
    if (!permissions.store) throw new PermissionError("this agent did not declare permissions.store");
    const problem = storeOpProblem(op);
    if (problem) throw problem.kind === "limit" ? new LimitError(problem.message) : new PermissionError(problem.message);
    spend("store");
    return backend.call(op, signal);
  };
  const store: AgentContext<Op, Rs>["store"] = {
    async get<T extends Json = Json>(key: string) {
      return (await storeCall({ op: "store.get", key })) as T | undefined;
    },
    async set(key, value, o) {
      await storeCall({ op: "store.set", key, value, ...(o?.ttlSeconds === undefined ? {} : { ttlSeconds: o.ttlSeconds }) });
    },
    async delete(key) {
      await storeCall({ op: "store.delete", key });
    },
    async list(o) {
      return (await storeCall({ op: "store.list", ...(o?.prefix ? { prefix: o.prefix } : {}), ...(o?.limit === undefined ? {} : { limit: o.limit }) })) as string[];
    },
  };

  const log = (level: "info" | "warn") => (message: string, data?: Json) => {
    if (++used.log > limits.log) return; // logging is best effort: past the ceiling it is dropped, never fatal
    void Promise.resolve(backend.call({ op: "log", level, message: String(message).slice(0, MAX_LOG_CHARS), ...(data === undefined ? {} : { data }) }, signal)).catch(() => undefined);
  };

  return Object.freeze({ options: opts.options, resources: opts.resources, signal, rpc, fetch: fetchPage, llm, cache, store, log: { info: log("info"), warn: log("warn") }, now: clock, secrets: Object.freeze({ ...opts.secrets }) });
}
