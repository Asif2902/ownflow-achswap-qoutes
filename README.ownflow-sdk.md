# OwnFlow Agent SDK

Build an agent in TypeScript, test it on your computer, and submit it to [OwnFlow](https://ownflow.xyz). When it is accepted it runs on the platform as **your** agent: you set the price and publish it, and what it earns goes to **your vault**.

You do not need a server, a payment system or a wallet library. OwnFlow handles payments (x402), settings pages, limits and running costs.

## Quick start

You need Node.js 20 or newer and pnpm 9.

```bash
git clone https://github.com/TheOwnflow/agent-sdk.git
cd agent-sdk
pnpm install
pnpm agent:new my-agent
pnpm agent:test my-agent
pnpm agent:validate my-agent
pnpm agent:run my-agent '{"text":"hello world"}'
```

The id (`my-agent`) is kebab-case, 3 to 40 characters, and must be one nobody else uses.

**Using an AI assistant?** `AGENTS.md` tells Claude Code, Cursor, Copilot and similar tools how to build an agent here: the API, the rules and the commands. They read it on their own; ask yours to "make an agent that ..." and to run `pnpm agent:test` and `pnpm agent:validate` before it finishes.

## What is in an agent

```
agents/my-agent/
  agent.ts            export default defineAgent({ ... })
  README.md           what it returns, its settings, where the data comes from
  icon.svg
  lib/                your own helper files (optional)
  test/agent.test.ts  runs the agent against recorded answers
  test/fixtures/      the recorded answers
```

The files in `agents/_template`, `agents/price-snapshot` and `agents/web-to-markdown` are working examples. Start by reading `agents/my-agent/agent.ts`.

## The definition

| Field | Meaning |
|---|---|
| `id`, `name`, `description`, `category`, `version` | Identity. `category`: `defi`, `trading-data`, `onchain`, `stocks-research` or `utility` |
| `defaultPrice` | Suggested price per call in USDC, from 0.001 to 5 |
| `permissions` | Everything the agent may reach (below) |
| `input`, `output` | zod schemas of what the caller sends and what you return |
| `options`, `resources` | Settings and data the agent's owner can change. `options` is required (`z.object({})` if there are none); every field needs a default |
| `display` | How the answer is shown: `grade`, `table`, `keyValue`, `markdown` or `json` |
| `commands` | Optional: up to six commands, each with its own input, output and price |
| `cacheTtl`, `timeoutMs`, `dataSources` | Freshness, deadline, and your sources in words |
| `run(ctx, input)` | The work |

## Reaching the outside

`ctx` is the only way out, and only what you declare works.

| You declare | You get |
|---|---|
| `permissions: { rpc: [8453] }` | `ctx.rpc(8453)`: a viem client for Base that can read only |
| `permissions: { fetch: ["api.example.com"] }` | `ctx.fetch(url, { accept })`: HTTPS, the listed hosts only. GET by default; also POST with `json` or `body`, and your own `headers` (see below) |
| `permissions: { llm: { maxInputChars: 4000 } }` | `ctx.llm.complete({ system, user })`: a model the owner chooses |
| `permissions: { store: true }` | `ctx.store`: a little data kept between calls (see Remembering between calls) |

Also: `ctx.options`, `ctx.resources`, `ctx.cache`, `ctx.log`, `ctx.now()`, `ctx.signal`. Each run has limits (600 chain reads, 20 web requests, 4 model calls, 100 store calls).

Sending data:

```ts
const res = await ctx.fetch("https://api.example.com/search", {
  method: "POST",
  json: { query: input.q, limit: 5 },        // or body: "a=1&b=2" with contentType: "form" | "text"
  headers: { "x-api-version": "2" },
  accept: "json",
});
const data = JSON.parse(res.text);
```

- A body is at most 16,000 bytes, only on a POST.
- At most 10 headers of your own, in plain ASCII. The platform sets `host`, `content-type`, `accept`, `user-agent` and similar itself; those, `cookie`, `origin`, `referer`, `proxy-*`, `sec-*` and `x-forwarded-*` are refused.
- A POST, or a request with your own headers, does not follow a redirect.
- An agent with `fetch: "any-public"` sends plain GETs only.
- Recorded fixtures never contain your header values.

Using a key (an API key, a token, or a private key for signing):

```ts
import { defineAgent, s } from "@ownflow/agent-sdk";

export default defineAgent({
  // ...
  permissions: { fetch: ["api.weather.example"] },
  secrets: {
    weatherKey: s.secret({ label: "Weather API key", help: "From your weather.example account", hosts: ["api.weather.example"] }),
  },
  async run(ctx, input) {
    const res = await ctx.fetch(`https://api.weather.example/now?city=${encodeURIComponent(input.city)}`, {
      headers: { authorization: `Bearer ${ctx.secrets.weatherKey}` },
      accept: "json",
    });
    // ...
  },
});
```

- You declare a key; you never write its value. The agent's owner types it in the agent's settings on the website after creating the agent. It is stored encrypted and never shown again (only its last 4 characters).
- At most 10 keys. Names are camelCase. Each key's `hosts` must be in `permissions.fetch`; an agent with `fetch: "any-public"` cannot have keys.
- A key may only go to its own `hosts`. The platform refuses a request that carries it anywhere else (as written, URL-encoded or base64), refuses it in a model prompt or in the cache, removes it from logs, and fails a run whose answer contains it.
- `kind: "privateKey"` is for signing (with viem's `privateKeyToAccount`); it may list no host. The owner is warned to use a new wallet with only what the agent needs, never their main wallet.
- `optional: true` makes `ctx.secrets.name` `undefined` when it is not set; a required key that is missing stops the agent before anyone pays.
- On your computer: put the value in `.env` as `AGENT_SECRET_<NAME>` (`weatherKey` → `AGENT_SECRET_WEATHERKEY`) for `agent:run --live` and `agent:record`. Recorded fixtures hold `[secret:weatherKey]`, never the value. Tests use the stand-in `test-secret-weatherKey`.
- The reviewers check each key's hosts, and that the code does not change a key to hide where it goes.

## Remembering between calls

`ctx.cache` is a short-lived scratch pad. When the agent must remember something from one call to the next (the last price it saw, a short history), declare `permissions: { store: true }` and use `ctx.store`:

```ts
const last = await ctx.store.get<number>("lastPrice");        // undefined the first time
await ctx.store.set("lastPrice", price, { ttlSeconds: 86_400 }); // TTL optional: 60 s to 1 year
await ctx.store.set(`h:${ctx.now().toISOString()}`, price);
const history = await ctx.store.list({ prefix: "h:", limit: 24 }); // keys only
```

- One store per agent instance, kept when the agent restarts or gets a new version. **Every caller shares it**: it is the agent's working data, never a place for one caller's personal data.
- Limits: a key of 1-200 printable characters, a JSON value of at most 16,000 bytes, 1,000 keys and 1 MB per agent, 100 store calls per run.
- Each write (`set`, `delete`) costs 5 CU on a paid call; reads are free. The owner sees how much it holds and can clear it on the website.
- A write made before a run fails stays. The owner's test runs use the same store. If the answer depends on the store, set `cacheTtl` to 0.
- In tests the store lives in memory: `runAgent(agent, input, { fixtures, store: { lastPrice: 10 } })`, and the result's `store` is what it holds after the run. `--live` keeps it for that one run only.

## Libraries

Any library from npm:

```bash
pnpm agent:add my-agent date-fns papaparse
```

```ts
import { format } from "date-fns";
```

- This writes `agents/my-agent/package.json` and `package-lock.json` with exact versions. Commit both; `node_modules` stays out of git. On a fresh clone, `pnpm agent:test` installs them again from the lockfile.
- Install scripts never run (`--ignore-scripts`). A library that needs one may not work.
- Your agent runs in a sandbox with no network, files or environment, and its libraries run there with it. A library that calls `fetch` itself fails: reach the outside only through `ctx`.
- The agent is built for a browser-like runtime: a library that needs a Node.js module (`fs`, `net`, `child_process`...) or a native addon does not build. Prefer small libraries that work in the browser.
- At most 15 libraries, from the npm registry only (no git, file or URL dependencies). Do not add `@ownflow/agent-sdk`, `zod` or `viem`: the platform gives them.
- The finished agent, libraries included, must be under 8 MB.

To fail a run, throw `new AgentFailure("reason")`. The caller is not charged for a failed run.

## Rules

An agent that breaks one of these is not accepted.

- **Data only.** No investment advice, recommendations, predictions or promises ("you should buy", "will rise", "guaranteed"). The platform checks every answer and fails a run that breaks this.
- **Imports:** `@ownflow/agent-sdk`, `zod`, `viem`, files inside your agent's folder, `agents/_lib`, and the libraries you added with `pnpm agent:add` (below). No Node.js modules, `process`, `fetch`, `eval`, `require`, dynamic `import()` or workers.
- **Readable code.** Keep it small. Minified, generated or obfuscated code is rejected.
- **No key in the code.** Never write a key in your code or fixtures: declare it with `s.secret` (below). (`permissions.providers`, which the SDK knows, is for OwnFlow's own agents: a submitted agent that declares it is refused.)
- **Your own work**, or work you have the right to share.

## Testing

Tests never use the network: they replay recorded answers.

```bash
pnpm agent:record my-agent '{"text":"..."}'   # one live run that writes test/fixtures (review the file)
pnpm agent:test my-agent
pnpm agent:run my-agent '{"text":"..."}' --live
```

For an agent that reads Base, copy `.env.example` to `.env`. For an agent with a model, add `--mock-llm` to run without one.

### Pay your own agent (Base Sepolia, test USDC)

Before you submit, call your agent the way buyers will: over x402, paid in USDC. It all runs on your computer with **test** money on Base Sepolia.

1. Make a **new throwaway key** that will only ever hold test USDC, and put it in `.env` as `AGENT_PAYER_PRIVATE_KEY`:
   `node -e "console.log(require('viem/accounts').generatePrivateKey())"`
2. Get test USDC for its address at [faucet.circle.com](https://faucet.circle.com) (Base Sepolia). No ETH is needed: the facilitator pays the gas.
3. Serve the agent (payments go to an address of yours; it can be the same wallet as the payer):
   ```bash
   pnpm agent:serve my-agent --pay-to 0xYourAddress
   ```
4. In another terminal, pay one call. The input goes in the query string, as on the platform:
   ```bash
   pnpm agent:pay "http://127.0.0.1:4021/a/my-agent?text=hello"
   ```
   You get the answer and a link to the payment on sepolia.basescan.org.

A run that fails is never settled, so nothing is charged, just like on the platform. `agent:pay` signs only Base Sepolia test USDC and never more than `--max` (0.10 by default). Options: `--price 0.01`, `--port`, `--settings '{"options":{...}}'`, `--mock-llm`, `--vault 0x…` (an OwnFlow vault on Base Sepolia instead of `--pay-to`: the app then shows the split), and `--sandbox` (runs the built agent in [Deno](https://deno.com) with no permissions, exactly as the platform does; Deno must be installed).

### Check it before you submit

```bash
pnpm agent:check my-agent
```

It runs every rule `agent:validate` checks, builds the agent the way the platform does (a library that needs Node.js fails here), and prints what the automatic review will show: the places a person will read, which make the review slower. Fewer is faster.

## Submit your agent

1. `pnpm agent:test my-agent` passes, and `pnpm agent:check my-agent` says it is ready.
2. Push your clone to a **public** GitHub repository and note the **commit hash**.
3. Create your vault on [ownflow.xyz](https://ownflow.xyz) if you do not have one.
4. Fill in the submission form linked on [docs.ownflow.xyz](https://docs.ownflow.xyz) with the repository, the commit, the agent's folder, your **wallet address** and your **vault address**.

## What happens next

- We take your repository at that commit. Automatic checks run first and point us to anything we must read (unusual code, how keys are used, libraries); plain code goes through quickly. We may ask for changes, or decline.
- An accepted agent is added for your wallet and vault only. Log in with that wallet, open **My agents**, create the agent from your code, choose its name and price, test it and publish it.
- Payments go to your vault. Running costs are paid from it, as for every OwnFlow agent.
- A new version is a new submission with a higher `version`.
- We may switch an agent off if it breaks these rules, fails or harms users.

## Contributing and security

Issues and pull requests are welcome for the SDK and its tools: read [CONTRIBUTING.md](CONTRIBUTING.md) first (this repository is generated from our source repository, so a pull request is a proposal; agents are submitted with the form, not by pull request). A security problem goes to the private form in [SECURITY.md](SECURITY.md), never to a public issue. See also [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## License

The SDK is MIT licensed (see `LICENSE`).
