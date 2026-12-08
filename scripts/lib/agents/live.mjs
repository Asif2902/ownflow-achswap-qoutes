// A LIVE backend for the developer's command line (`pnpm agent:run --live`, `pnpm agent:record`): the same ops an agent sends, answered by the real chain and the
// real web. It is a dev tool, not the platform's host: the platform's backend adds the safeFetch protections, the model and the cache. Here: https only, a size
// cap, a time cap, and no model (record agents with a model through the platform, or give the CLI a mock answer with --mock-llm).
// A data provider the agent declared (permissions.providers) is called with the key of THIS computer's .env, added here and removed from the answer, so a
// recorded fixture never holds it. A submitted agent gets no key.
// ctx.store is kept in this process only (the SDK checked each op already): a run starts with an empty store, nothing is written to this computer.
import { FETCH_CONTENT_TYPES, MemoryStore, PROVIDERS, providerOfHost, providerUrlProblem } from "@ownflow/agent-sdk";
import { readDotenv } from "../../foundry.mjs";

const MAX_BODY = 1_000_000;

export function cliEnv() {
  return { ...readDotenv(), ...process.env };
}

async function jsonRpc(url, method, params, signal) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal });
  if (!res.ok) throw new Error(`the RPC answered ${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(body.error.message ?? "RPC error");
  return body.result;
}

/** `providers`: the ones the agent being run declared (empty for a submitted agent). `fetcher` is replaced in tests. */
export function liveBackend({ mockLlm = false, providers = [], env = cliEnv(), fetcher = fetch } = {}) {
  const rpcUrl = env.TOKEN_SAFETY_RPC_URL;
  const logsUrl = env.BASE_LOGS_RPC_URL || rpcUrl;
  const cache = new Map();
  const store = new MemoryStore();

  async function askProvider(id, asked, signal) {
    const problem = providerUrlProblem(asked);
    if (problem) throw new Error(problem);
    const p = PROVIDERS[id];
    const url = `https://${p.host}${asked.pathname}${asked.search}`;
    const answer = (status, text) => ({ status, finalUrl: url, contentType: "application/json", text, truncated: false });
    const key = env[p.keyEnv];
    // the same answer the platform gives without a key, so the agent behaves the same here
    if (!key) return answer(503, JSON.stringify({ code: 503, status: "error", message: `${p.name} is not set up on this computer (${p.keyEnv} in .env)` }));
    const res = await fetcher(url, { redirect: "manual", signal: signal ?? AbortSignal.timeout(15_000), headers: { ...p.authHeader(key), accept: "application/json", "user-agent": "ownflow-agent-cli" } });
    if (res.status >= 300 && res.status < 400) throw new Error("a redirect of a request with a key is not followed");
    const text = (await res.text()).slice(0, MAX_BODY);
    return answer(res.status, text.split(key).join("[removed]"));
  }

  return {
    async call(op, signal) {
      switch (op.op) {
        case "rpc.request": {
          if (!rpcUrl) throw new Error("set TOKEN_SAFETY_RPC_URL in .env (a Base mainnet RPC) to run an agent live");
          return jsonRpc(op.method === "eth_getLogs" ? logsUrl : rpcUrl, op.method, op.params, signal);
        }
        case "fetch": {
          const asked = new URL(op.url);
          const provider = providerOfHost(asked.hostname);
          if (provider && providers.includes(provider)) return askProvider(provider, asked, signal);
          // the same request shape the platform sends: the agent's own headers first, ours over them; a POST or a request with headers follows no redirect
          const own = Object.fromEntries(Object.entries(op.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
          const plain = (op.method ?? "GET") === "GET" && Object.keys(own).length === 0;
          const headers = { ...own, "user-agent": "ownflow-agent-cli", ...(op.body === undefined ? {} : { "content-type": FETCH_CONTENT_TYPES[op.contentType ?? "json"] }) };
          const res = await fetcher(op.url, { method: op.method ?? "GET", redirect: plain ? "follow" : "manual", signal: signal ?? AbortSignal.timeout(15_000), headers, ...(op.body === undefined ? {} : { body: op.body }) });
          if (!plain && res.status >= 300 && res.status < 400) throw new Error("a redirect of a POST or of a request with headers is not followed");
          const buf = Buffer.from(await res.arrayBuffer());
          return { status: res.status, finalUrl: res.url, contentType: (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase(), text: buf.subarray(0, MAX_BODY).toString("utf8"), truncated: buf.length > MAX_BODY };
        }
        case "llm.complete": {
          if (!mockLlm) throw new Error("the command line has no language model: use --mock-llm for a fixed answer, or run it through the platform");
          return { text: `Mock answer to: ${op.user.slice(0, 80)}`, inputTokens: Math.ceil(op.user.length / 4), outputTokens: 12, droppedSentences: 0, model: "mock" };
        }
        case "cache.get":
          return cache.get(op.key);
        case "cache.set":
          cache.set(op.key, op.value);
          return null;
        case "store.get":
        case "store.set":
        case "store.delete":
        case "store.list":
          return store.answer(op).result;
        case "log":
          console.error(`[agent ${op.level}] ${op.message}`, op.data ?? "");
          return null;
      }
    },
  };
}

/** The providers a developer's run may use: what the agent declares, nothing for a submitted agent. */
export const providersFor = (def, submission) => (submission ? [] : [...(def.permissions?.providers ?? [])]);

/** The env name a developer puts a secret's value under: AGENT_SECRET_<NAME> (apiKey -> AGENT_SECRET_APIKEY). .env never goes to git. */
export const secretEnvName = (name) => `AGENT_SECRET_${name.toUpperCase()}`;

/** The values of the agent's declared secrets from this computer's .env, and the names that are missing. */
export function secretsFromEnv(def, env = cliEnv()) {
  const values = {};
  const missing = [];
  for (const spec of def.secrets ?? []) {
    const v = env[secretEnvName(spec.name)];
    if (typeof v === "string" && v.trim()) values[spec.name] = v.trim();
    else if (spec.required) missing.push(secretEnvName(spec.name));
  }
  return { values, missing };
}
