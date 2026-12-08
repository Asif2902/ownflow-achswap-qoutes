import { describe, expect, it } from "vitest";
import { AgentFailure, defineAgent, executeAgent, prepareCall, s, z, type Backend } from "./index.js";
import { baseDef, multiDef } from "./defineAgent.test.js";
import { fixtureBackend, keyOf, MissingFixtureError, mergeFixtures, recordingBackend, runAgent, stable } from "./testing/index.js";

const NOW = new Date("2026-11-25T10:00:00Z");
const none: Backend = { call: async () => { throw new Error("no backend expected"); } };
const make = (over: Record<string, unknown> = {}) => defineAgent({ ...baseDef(), ...over } as never);
const run = (agent: ReturnType<typeof make>, input: unknown, settings?: { options?: unknown; resources?: unknown }, backend: Backend = none, command?: string) => executeAgent(agent, input, { command, settings, backend, now: () => NOW });
const WHO = "0x0000000000000000000000000000000000000001" as const;

describe("executeAgent: the one pipeline", () => {
  it("runs an agent, validates its output, stamps sources and asOf, and reports usage", async () => {
    const r = await run(make(), { value: "21" }); // text from a query string is coerced
    expect(r).toMatchObject({ ok: true, output: { result: 21, asOf: NOW.toISOString(), sources: ["Nothing: it echoes its input"] }, asOf: NOW.toISOString() });
    if (r.ok) expect(r.usage).toMatchObject({ rpc: 0, fetch: 0, llm: 0, inputTokens: 0 });
  });

  it("keeps the agent's own sources and timestamp when it gives them", async () => {
    const a = make({ output: z.object({ result: z.number(), sources: z.array(z.string()), checkedAt: z.string() }), run: async () => ({ result: 1, sources: ["rpc", "goplus"], checkedAt: "2026-11-25T09:00:00.000Z" }) });
    expect(await run(a, { value: 1 })).toMatchObject({ ok: true, output: { sources: ["rpc", "goplus"], asOf: "2026-11-25T09:00:00.000Z" } });
  });

  it("refuses bad settings and bad input BEFORE running anything, and an agent's own check before payment", async () => {
    const a = make({ check: (i: { value: number }, settings: { options: { factor: number } }) => (i.value * settings.options.factor > 100 ? "that value is too large" : null) });
    expect(await run(a, { value: 1 }, { options: { factor: 99 } })).toMatchObject({ ok: false, kind: "invalid-settings", reason: expect.stringContaining("options: factor") });
    expect(await run(a, { value: "abc" })).toMatchObject({ ok: false, kind: "invalid-input", reason: expect.stringContaining("value") });
    expect(await run(a, {})).toMatchObject({ ok: false, kind: "invalid-input" });
    expect(await run(a, { value: 500 })).toMatchObject({ ok: false, kind: "refused", reason: "that value is too large" });
    expect(await run(a, { value: 30 }, { options: { factor: 5 } })).toMatchObject({ ok: false, kind: "refused" }); // the check sees the owner's options
    expect(prepareCall(a, undefined, { value: 5 }, {})).toMatchObject({ ok: true, input: { value: 5 }, options: { factor: 2 }, resources: {}, command: { name: "default" } });
    expect(prepareCall(a, undefined, { value: 500 }, {})).toMatchObject({ ok: false, kind: "refused" });
  });

  it("a run that fails, however it fails, is a failed run with a kind (nobody is charged)", async () => {
    const failing = (fn: () => Promise<unknown>) => make({ run: fn });
    expect(await run(failing(async () => { throw new AgentFailure("rpc said no", "the chain could not be read"); }), { value: 1 })).toMatchObject({ ok: false, kind: "failure", reason: "rpc said no", publicReason: "the chain could not be read" });
    expect(await run(failing(async () => { throw new Error("boom"); }), { value: 1 })).toMatchObject({ ok: false, kind: "error", reason: "boom" });
    expect(await run(failing(async () => ({ result: "not a number" })), { value: 1 })).toMatchObject({ ok: false, kind: "bad-output", publicReason: "the agent could not produce a valid answer" });
  });

  it("an undeclared reach is a permission failure; a runaway agent hits its ceiling", async () => {
    const reach = make({ run: async (ctx: { rpc(id: number): unknown }) => { ctx.rpc(8453); return { result: 1 }; } });
    expect(await run(reach, { value: 1 })).toMatchObject({ ok: false, kind: "permission", reason: expect.stringContaining("did not declare chain 8453") });
    const greedy = make({ permissions: { rpc: [8453] }, run: async (ctx: { rpc(id: number): { getBalance(a: { address: `0x${string}` }): Promise<unknown> } }) => { for (;;) await ctx.rpc(8453).getBalance({ address: WHO }); } });
    const backend: Backend = { call: async () => "0x1" };
    expect(await executeAgent(greedy, { value: 1 }, { backend, limits: { rpc: 5 } })).toMatchObject({ ok: false, kind: "limit" });
  });

  it("stops an agent that runs past its timeout", async () => {
    const slow = make({ timeoutMs: 1_000, run: () => new Promise(() => undefined) });
    const t0 = Date.now();
    expect(await run(slow, { value: 1 })).toMatchObject({ ok: false, kind: "timeout" });
    expect(Date.now() - t0).toBeLessThan(2_500);
  });

  it("the wording rule is the platform's: advice in the output fails the run, except in the keys that hold other people's words", async () => {
    const preachy = make({ output: z.object({ result: z.number(), note: z.string() }), run: async () => ({ result: 1, note: "You should buy this." }) });
    expect(await run(preachy, { value: 1 })).toMatchObject({ ok: false, kind: "wording", reason: expect.stringContaining("note") });
    const exempt = make({ output: z.object({ result: z.number(), note: z.string() }), freeTextKeys: ["note"], run: async () => ({ result: 1, note: "You should buy this." }) });
    expect(await run(exempt, { value: 1 })).toMatchObject({ ok: true });
  });

  it("counts what the run did: calls by kind and the model's tokens", async () => {
    const a = make({
      permissions: { rpc: [8453], llm: { maxInputChars: 1_000 } },
      run: async (ctx: { rpc(id: number): { getBalance(a: { address: `0x${string}` }): Promise<unknown> }; llm: { complete(r: { user: string }): Promise<unknown> } }) => {
        await ctx.rpc(8453).getBalance({ address: WHO });
        await ctx.llm.complete({ user: "hello" });
        await ctx.llm.complete({ user: "again" });
        return { result: 1 };
      },
    });
    const backend: Backend = { call: async (op) => (op.op === "llm.complete" ? { text: "ok", inputTokens: 10, outputTokens: 4, droppedSentences: 1, model: "m1" } : "0x1") };
    const r = await executeAgent(a, { value: 1 }, { backend });
    expect(r.usage).toMatchObject({ rpc: 1, llm: 2, inputTokens: 20, outputTokens: 8, droppedSentences: 2, model: "m1" });
  });
});

describe("commands", () => {
  const multi = () =>
    defineAgent({
      ...multiDef(),
      run: async (_ctx: unknown, command: string, input: { value: number }) => (command === "deep" ? { result: input.value * 10, detail: "deep" } : { result: input.value }),
    } as never);

  it("runs the command it is asked for, each with its own input and output schema", async () => {
    const a = multi();
    expect(await run(a, { value: 2 }, undefined, none, "quick")).toMatchObject({ ok: true, command: "quick", output: { result: 2 } });
    expect(await run(a, { value: 2 }, undefined, none, "deep")).toMatchObject({ ok: true, command: "deep", output: { result: 20, detail: "deep" } });
  });

  it("an agent with several commands needs one named; an unknown name is refused before anything runs", async () => {
    const a = multi();
    expect(await run(a, { value: 2 })).toMatchObject({ ok: false, kind: "unknown-command", reason: expect.stringContaining("choose one of quick, deep") });
    expect(await run(a, { value: 2 }, undefined, none, "nope")).toMatchObject({ ok: false, kind: "unknown-command", reason: expect.stringContaining('no command "nope"') });
  });

  it("a command's answer is checked against ITS output schema", async () => {
    const wrong = defineAgent({ ...multiDef(), run: async () => ({ result: 1 }) } as never); // deep must also give "detail"
    expect(await run(wrong, { value: 2 }, undefined, none, "quick")).toMatchObject({ ok: true });
    expect(await run(wrong, { value: 2 }, undefined, none, "deep")).toMatchObject({ ok: false, kind: "bad-output" });
  });

  it("a single-command agent answers to its own name 'default' or to none at all", async () => {
    expect(await run(make(), { value: 1 })).toMatchObject({ ok: true, command: "default" });
    expect(await run(make(), { value: 1 }, undefined, none, "default")).toMatchObject({ ok: true });
  });
});

describe("options and resources reach the agent, validated and capped", () => {
  const withResources = (run: (ctx: any) => unknown) =>
    make({
      resources: z.object({ glossary: s.glossary({ label: "Glossary", help: "Terms.", default: [] }), notes: s.longText({ label: "Notes", help: "Notes.", default: "", max: 20_000 }) }),
      output: z.object({ result: z.number(), seen: z.unknown().optional() }),
      run: async (ctx: unknown) => ({ result: 1, seen: await run(ctx) }),
    });

  it("the agent sees its own options (defaults filled in) and the owner's resources", async () => {
    const a = withResources((ctx) => ({ options: ctx.options, resources: ctx.resources }));
    const r = await run(a, { value: 1 }, { options: { factor: 7 }, resources: { glossary: "TVL = total value locked" } });
    expect(r).toMatchObject({ ok: true, output: { seen: { options: { factor: 7 }, resources: { glossary: [{ term: "TVL", meaning: "total value locked" }], notes: "" } } } });
    expect(await run(a, { value: 1 })).toMatchObject({ ok: true, output: { seen: { options: { factor: 2 }, resources: { glossary: [], notes: "" } } } });
  });

  it("refuses resources that do not fit their field, or weigh more than 64 KB in total, before the agent runs", async () => {
    const a = withResources(() => null);
    expect(await run(a, { value: 1 }, { resources: { glossary: [{ term: "a", meaning: "" }] } })).toMatchObject({ ok: false, kind: "invalid-settings", reason: expect.stringContaining("resources: glossary") });
    const big = { notes: "x".repeat(20_000) };
    const bigGlossary = Array.from({ length: 200 }, (_, i) => ({ term: `term-${i}`, meaning: "m".repeat(200) }));
    expect(await run(a, { value: 1 }, { resources: { ...big, glossary: bigGlossary } })).toMatchObject({ ok: false, kind: "invalid-settings", reason: expect.stringContaining("64 KB") });
  });
});

describe("the test harness: recorded responses, no network", () => {
  const balanceAgent = make({
    permissions: { rpc: [8453], fetch: ["api.example.com"] },
    output: z.object({ result: z.number(), balanceWei: z.string(), page: z.string() }),
    run: async (ctx: { rpc(id: number): { getBalance(a: { address: `0x${string}` }): Promise<bigint> }; fetch(u: string): Promise<{ text: string }> }, input: { value: number }) => ({
      result: input.value,
      balanceWei: String(await ctx.rpc(8453).getBalance({ address: WHO })),
      page: (await ctx.fetch("https://api.example.com/x")).text,
    }),
  });
  const page = { result: { status: 200, finalUrl: "https://api.example.com/x", contentType: "text/plain", text: "hello", truncated: false } };
  const fixtures = {
    [`rpc:8453:eth_getBalance:${stable([WHO, "latest"])}`]: { result: "0xde0b6b3a7640000" },
    "fetch:https://api.example.com/x": page,
  };

  it("replays an agent against fixtures and shows every request it made", async () => {
    const r = await runAgent(balanceAgent, { value: 3 }, { fixtures, now: () => NOW });
    expect(r).toMatchObject({ ok: true, output: { result: 3, balanceWei: String(10n ** 18n), page: "hello" } });
    expect(r.ops.map((o) => o.op)).toEqual(["rpc.request", "fetch"]);
  });

  it("a request with no fixture FAILS the run and names the request (no silent network)", async () => {
    const r = await runAgent(balanceAgent, { value: 3 }, { fixtures: { "fetch:https://api.example.com/x": page } });
    expect(r).toMatchObject({ ok: false, reason: expect.stringContaining("MISSING FIXTURE: rpc:8453:eth_getBalance") });
    expect(r.misses).toHaveLength(1);
    expect(new MissingFixtureError("k").message).toContain("pnpm agent:record");
  });

  it("a recorded error is replayed as an error", async () => {
    const withError = { ...fixtures, "fetch:https://api.example.com/x": { error: "the page answered 500" } };
    expect(await runAgent(balanceAgent, { value: 3 }, { fixtures: withError })).toMatchObject({ ok: false });
  });

  it("keys do not depend on the case of hex, or the order of keys", () => {
    expect(keyOf({ op: "rpc.request", chainId: 8453, method: "eth_call", params: [{ to: "0xABC0", data: "0xDEAD" }, "latest"] })).toBe(keyOf({ op: "rpc.request", chainId: 8453, method: "eth_call", params: [{ data: "0xdead", to: "0xabc0" }, "latest"] }));
    expect(keyOf({ op: "cache.get", key: "k" })).toBeUndefined();
    // a plain GET keeps its old key; a POST is told apart by its body; header values (keys, perhaps) never go into a key
    const url = "https://api.example.com/x";
    expect(keyOf({ op: "fetch", url, accept: "json", method: "GET", headers: { authorization: "Bearer SECRET" } })).toBe(`fetch:${url}`);
    const post = (body: string, headers?: Record<string, string>) => keyOf({ op: "fetch", url, accept: "json", method: "POST", body, contentType: "json", ...(headers ? { headers } : {}) });
    expect(post("{\"a\":1}")).not.toBe(post("{\"a\":2}"));
    expect(post("{}", { authorization: "Bearer SECRET" })).toBe(post("{}"));
    expect(post("{}", { authorization: "Bearer SECRET" })).not.toContain("SECRET");
    expect(mergeFixtures({ a: { result: 1 } }, { a: { result: 2 }, b: { result: 3 } })).toEqual({ a: { result: 2 }, b: { result: 3 } });
  });

  it("the cache and the log are kept in memory during a run", async () => {
    const a = make({ run: async (ctx: { cache: { get(k: string): Promise<unknown>; set(k: string, v: unknown): Promise<void> }; log: { info(m: string): void } }) => { await ctx.cache.set("k", 7); ctx.log.info("hi"); return { result: Number(await ctx.cache.get("k")) }; } });
    const r = await runAgent(a, { value: 1 }, { fixtures: {} });
    expect(r).toMatchObject({ ok: true, output: { result: 7 } });
    await new Promise((x) => setTimeout(x, 5));
    expect(r.logs.map((l) => l.message)).toContain("hi");
  });

  it("recording wraps a live backend and keeps what it answered, errors included, but not the cache or the log", async () => {
    const live: Backend = { call: async (op) => { if (op.op === "fetch") throw new Error("down"); return op.op === "rpc.request" ? "0x5" : null; } };
    const rec = recordingBackend(live);
    await rec.call({ op: "rpc.request", chainId: 8453, method: "eth_blockNumber", params: [] });
    await expect(rec.call({ op: "fetch", url: "https://a.example.com/", accept: "text" })).rejects.toThrow("down");
    await rec.call({ op: "cache.get", key: "k" });
    expect(rec.entries).toEqual({ "rpc:8453:eth_blockNumber:[]": { result: "0x5" }, "fetch:https://a.example.com/": { error: "down" } });
    expect(fixtureBackend(rec.entries)).toBeDefined();
  });
});
