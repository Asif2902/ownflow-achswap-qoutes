# AGENTS.md: building an OwnFlow agent

Instructions for AI coding assistants (Claude Code, Cursor, Copilot, Codex...) working in this repository. People: start with README.md.

This repository is the OwnFlow Agent SDK. An **agent** is one folder `agents/<id>/` that exports `defineAgent({...})`. The platform runs it per paid call, in a sandbox with no network, files or environment. Its ONLY way to the outside is `ctx`.

## Commands

```bash
pnpm install                                     # once (also builds the SDK)
pnpm agent:new <id>                              # new agent from agents/_template
pnpm agent:add <id> <library>[@version]          # add an npm library to one agent
pnpm agent:test <id>                             # its tests (vitest, recorded fixtures, no network)
pnpm agent:validate <id>                         # every rule the platform checks; must pass before submitting
pnpm agent:run <id> '<input json>' [--live] [--mock-llm] [--settings '<json>'] [--command <name>]
pnpm agent:record <id> '<input json>'            # one live run that writes test/fixtures/
pnpm agent:check <id>                            # validate + the platform's build + what the automatic review will flag
pnpm agent:serve <id> --pay-to 0x…               # the agent as a paid x402 endpoint on 127.0.0.1:4021 (Base Sepolia test USDC)
pnpm agent:pay "http://127.0.0.1:4021/a/<id>?<input>"   # pays one call with AGENT_PAYER_PRIVATE_KEY from .env
pnpm typecheck
```

After every change: `pnpm agent:test <id>` and `pnpm agent:validate <id>`. Never finish with either failing. Before submitting, `pnpm agent:check <id>` must say it is ready.

`agent:serve` and `agent:pay` move real (test) tokens: run them only when the person asks. Never create, print or fund a key yourself; `AGENT_PAYER_PRIVATE_KEY` is theirs to set, and it must be a throwaway key holding only Base Sepolia test USDC.

## Files of an agent

```
agents/<id>/
  agent.ts             export default defineAgent({ ... })
  README.md            what it returns, its settings, where the data comes from (at least 80 characters)
  icon.svg             a plain SVG: no script, no event handler, no external link
  lib/*.ts             optional helpers
  package.json, package-lock.json   only if it uses libraries (written by pnpm agent:add; commit both)
  test/agent.test.ts   required
  test/fixtures/*.json recorded answers (required if the agent reaches the outside)
```

`<id>`: kebab-case, 3 to 40 characters, equal to the folder name and to `defineAgent({ id })`. Do not edit `manifest.json`, `releases.json` or `agents/_generated/`: tools write them.

## The definition

```ts
import { AgentFailure, defineAgent, s, z } from "@ownflow/agent-sdk";

export default defineAgent({
  id: "my-agent",
  name: "My Agent",                       // shown to users
  description: "One or two sentences on what it reports. Data only.",
  category: "utility",                    // defi | trading-data | onchain | stocks-research | utility
  version: "0.1.0",                       // semver
  defaultPrice: "0.005",                  // USDC per call, 0.001 to 5, as a string
  cacheTtl: { default: 60, min: 0, max: 600 },   // seconds (or one number), 0 to 86400
  timeoutMs: 15_000,                      // 1000 to 60000
  dataSources: ["Where the data comes from, in words"],
  permissions: { rpc: [8453], fetch: ["api.example.com"], llm: { maxInputChars: 4000 } },  // only what you use; {} for none
  options: z.object({                     // the owner's settings; REQUIRED (z.object({}) if none); every field needs a default
    limit: s.number({ label: "Rows", help: "How many rows to return.", min: 1, max: 50, integer: true, default: 10 }),
  }),
  input: z.object({                       // what the caller sends
    token: s.address({ label: "Token", help: "A token address on Base." }),
  }),
  output: z.object({ price: z.number(), symbol: z.string() }),   // JSON only
  display: { type: "keyValue", items: [{ label: "Price", path: "price", format: "usd" }, { label: "Symbol", path: "symbol" }] },
  freeTextKeys: ["symbol"],               // output keys holding someone else's words (skipped by the wording check)
  check(input, settings) { return null; },  // optional: a sentence refuses the call before it runs
  async run(ctx, input) {
    return { price: 1, symbol: "X" };
  },
});
```

Settings fields (`s.*`, each needs `label` and `help`):
- `options` (knobs): `s.number({min,max,integer,default})`, `s.boolean({default})`, `s.text({min,max,pattern,patternHint,default})`, `s.address()`, `s.select({options:[{value,label}],default})`, `s.list({options?,max,min,itemPattern,itemHint,default})`.
- `resources` (the owner's own data, optional): `s.glossary`, `s.tokenList`, `s.urlList` (needs `permissions.fetch`), `s.longText`.
- `secrets` (keys the owner types in): `s.secret`, see below.
- Read them as `ctx.options.x`, `ctx.resources.x`, `ctx.secrets.x`.

Several actions: replace `input`/`output`/`display`/`run(ctx, input)` with `commands: { name: { description, input, output, display, defaultPrice? } }` (at most 6) and `run(ctx, command, input)`.

Display (one or a list): `keyValue` `{items:[{label,path,format?}]}`, `table` `{rows, columns:[{key,label,format?}]}`, `grade` `{grade, score?, reasons?}`, `markdown` `{path}`, `json` `{path?}`. Formats: `text`, `number`, `usd`, `percent`, `address`, `date`, `boolean`. Every `path` must exist in `output`.

## ctx: the only way out

| Declare in `permissions` | Use |
|---|---|
| `rpc: [8453]` (Base only) | `ctx.rpc(8453)`: a viem `PublicClient` that can only READ (`readContract`, `getBalance`, `getLogs`, `multicall`...) |
| `fetch: ["api.example.com"]` (a host covers its subdomains; at most 20) | `ctx.fetch(url, init?)` → `{ status, finalUrl, contentType, text, truncated }`. https only. Parse JSON yourself: `JSON.parse(res.text)` |
| `fetch: "any-public"` | any public https page, plain GET only. Only for an agent whose input is a user-chosen URL; reviewers question it |
| `llm: { maxInputChars: 4000 }` | `ctx.llm.complete({ system?, user, maxOutputTokens?, json? })` → `{ text, ... }`. The owner picks the model |
| `store: true` | `ctx.store`: data kept between calls (see Store below) |

`ctx.fetch` options: `{ accept?: "text" | "json" | "any", method?: "GET" | "POST", json?: any, body?: string, contentType?: "json" | "form" | "text", headers?: Record<string,string> }`. A body only on POST, at most 16,000 bytes. At most 10 own headers, plain ASCII; the platform sets `host`, `content-type`, `accept`, `user-agent`, `cookie`, `origin`, `referer`, `proxy-*`, `sec-*` and `x-forwarded-*` itself and refuses them. A POST or a request with headers does not follow redirects.

Always available: `ctx.cache.get(key)` / `ctx.cache.set(key, jsonValue, ttlSeconds?)`, `ctx.log.info(msg, data?)` / `ctx.log.warn(...)`, `ctx.now()` (use it, not `new Date()`, so tests are stable), `ctx.signal` (aborted at the deadline).

Limits per run: 600 chain reads, 20 web requests, 4 model calls, 200 cache calls, 100 store calls, 50 log lines. Batch chain reads with `multicall`.

Store (`permissions.store: true`): `await ctx.store.get<T>(key)` (undefined when absent), `await ctx.store.set(key, jsonValue, { ttlSeconds? })`, `await ctx.store.delete(key)`, `await ctx.store.list({ prefix?, limit? })` → keys. Unlike `ctx.cache` it survives restarts and new versions. Limits: key 1-200 printable ASCII characters, value at most 16,000 bytes of JSON, TTL 60 s to 1 year (none = until deleted), list at most 100 keys; per agent 1,000 keys and 1 MB in total ("the agent's storage is full" fails the run). Each write (set or delete) costs 5 CU on a paid call; reads are free. One store per agent instance, shared by EVERY caller: never keep one caller's personal data in it. Writes made before a run fails stay. Set `cacheTtl` to 0 when the answer depends on the store (a cached answer skips the run). Never put a secret in a key or a value (the run fails).

Failing: `throw new AgentFailure("reason for the log", "reason the caller may see")`. The caller is not charged for a failed run. A bad status from an API is a failure, not an answer.

## Hard rules (validate or review refuses the agent)

1. **Never** use `fetch`, `process`, `globalThis`, `eval`, `new Function`, `require`, dynamic `import()`, `WebSocket`, `XMLHttpRequest`, `EventSource`, workers or any Node.js module (`node:*`, `fs`, `path`, `crypto`, `child_process`...). Everything goes through `ctx`.
2. **Imports allowed:** `@ownflow/agent-sdk` (also exports `z`), `zod`, `viem` and `viem/*`, files inside the agent's folder, `agents/_lib/*`, and libraries in the agent's `package.json`. Tests may also import `vitest`, `@ownflow/agent-sdk/testing` and `node:url`.
3. **Data only, no advice.** Never write or return "buy", "sell", "you should", "recommended", "will rise", "guaranteed", "good investment", predictions or promises: not in code strings, README, names, descriptions or output. Say what the data is ("rule-based", "reported", "as of"). The platform scans every answer and fails a run that breaks this.
4. **No keys in code, fixtures, README or tests.** Declare secrets (below).
5. **Smallest permissions** that work; every host must be one the agent really calls.
6. No work at import time (top-level code only defines things), no loop without a bound, no state between runs except `ctx.cache` and `ctx.store`.
7. Readable code: no minified, generated or obfuscated code, no strings assembled to hide a property or a URL.
8. Output must match `output` exactly (zod) and be plain JSON (no `bigint`: convert with `Number()` or `.toString()`; no `Date`: use ISO strings).

The platform's review is mostly automatic. These make a person read the code, which slows the review: `constructor`, `__proto__`, `prototype`, a property name built from text (`x["a" + "b"]`), `Reflect`, `Proxy`, `String.fromCharCode`, `charCodeAt`, `atob`/`btoa`, escape codes (`\x41`), long base64 or hex text, lines over 250 characters, `while (true)` / `for (;;)`, any statement or `await` at the top level, a secret used anywhere but a `ctx.fetch` url or headers (or `privateKeyToAccount`), `fetch: "any-public"`, a private key, and a library with a copyleft or no license, an install script or a serious vulnerability. Avoid them unless the agent needs them.

## Secrets (API keys, tokens, a signing key)

```ts
permissions: { fetch: ["api.weather.example"] },
secrets: {
  weatherKey: s.secret({ label: "Weather API key", help: "From your weather.example account", hosts: ["api.weather.example"] }),
},
// in run:
const res = await ctx.fetch(url, { headers: { authorization: `Bearer ${ctx.secrets.weatherKey}` }, accept: "json" });
```

- camelCase names, at most 10; each `hosts` entry must be in `permissions.fetch`; not with `fetch: "any-public"`.
- A key may go ONLY to its own hosts. Sending it elsewhere, to the model, into the cache or into the output fails the run. Never transform a key (reverse, split, encode) to get around this.
- `kind: "privateKey"` for signing with viem's `privateKeyToAccount` (no host needed). The chain stays read-only: the agent can sign, never send a transaction.
- `optional: true` → `ctx.secrets.x` may be `undefined`; handle it.
- Locally: `.env` holds `AGENT_SECRET_<NAME>` (`weatherKey` → `AGENT_SECRET_WEATHERKEY`) for `--live` and `agent:record`. Tests get the stand-in `test-secret-<name>`.

## Libraries

`pnpm agent:add <id> <library>`, then `import { x } from "<library>"`. Do not edit `package.json` by hand.
- Exact versions from the npm registry; at most 15; never add `@ownflow/agent-sdk`, `zod` or `viem` (already provided).
- Install scripts never run. The agent is built for a browser-like runtime: a library that needs Node.js modules or a native addon fails. Prefer small, browser-compatible libraries; check before adding one.
- A library cannot reach the network either; only `ctx` can. The built agent must stay under 8 MB.

## Tests

```ts
import { fileURLToPath } from "node:url";
import { runAgent } from "@ownflow/agent-sdk/testing";
import { describe, expect, it } from "vitest";
import agent from "../agent.js";

const fixtures = fileURLToPath(new URL("./fixtures", import.meta.url));
const NOW = () => new Date("2026-11-25T10:00:00Z");

describe("my-agent", () => {
  it("returns the price", async () => {
    const r = await runAgent(agent, { token: "0x..." }, { fixtures, now: NOW });
    expect(r).toMatchObject({ ok: true, output: { symbol: "X" } });
  });
  it("refuses bad input", async () => {
    expect(await runAgent(agent, { token: "nope" }, { fixtures })).toMatchObject({ ok: false, kind: "invalid-input" });
  });
});
```

- `runAgent(agent, input, { fixtures, settings?: { options, resources }, now?, command?, store? })` runs it exactly as the platform does. `store` is what `ctx.store` holds before the run (`{ key: value }`); the result's `store` is what it holds after. Result: `{ ok: true, output, ops }` or `{ ok: false, kind, reason }`.
- Tests never use the network: every `ctx.rpc` / `ctx.fetch` call is answered from `test/fixtures/`. A call with no recorded answer fails. To make fixtures, run `pnpm agent:record <id> '<input>'` (needs `.env`: `TOKEN_SAFETY_RPC_URL` for Base reads, `AGENT_SECRET_*` for keys), then read the written file. Never hand-write a real key into a fixture.
- Cover: a normal answer, every option that changes the output, refused input, and an outside failure (an error status) if the agent calls out.
- Agents with `llm`: the command line has no model; `pnpm agent:run <id> '<input>' --mock-llm` (and `agent:record ... --mock-llm`) answers with a fixed mock text.

## Workflow for a new agent

1. `pnpm agent:new <id>`; read `agents/<id>/agent.ts` and the examples `agents/price-snapshot` (chain reads) and `agents/web-to-markdown` (web pages, model).
2. Write the definition: the smallest `permissions`, clear `label`/`help` for every field, a precise `output` schema and a `display` that shows it.
3. Write `run` using only `ctx`. Fail with `AgentFailure` on bad upstream data.
4. Write README.md (what it returns, each setting, data sources, limits) and a simple icon.svg.
5. Record fixtures, write tests, then `pnpm agent:test <id>`, `pnpm agent:validate <id>`, `pnpm typecheck`.
6. To change a released agent: raise `version` (a breaking change of options, inputs or outputs needs a new major).

Submitting (a person does this): push to a public GitHub repository and use the form linked on docs.ownflow.xyz. Do not invent submission steps.
