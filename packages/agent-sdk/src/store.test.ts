import { describe, expect, it } from "vitest";
import { defineAgent } from "./defineAgent.js";
import { describePermissions, permissionsSchema } from "./permissions.js";
import { STORE_LIMITS, storeOpProblem } from "./ops.js";
import { s } from "./settings.js";
import { MemoryStore } from "./store.js";
import { runAgent } from "./testing/index.js";
import { z } from "zod";

const agent = (body: (ctx: any, input: any) => Promise<unknown>, permissions: Record<string, unknown> = { store: true }, secrets?: Record<string, unknown>) =>
  defineAgent({
    id: "store-test", name: "Store test", description: "A throw-away agent for the store tests: it keeps numbers between calls.", category: "utility", version: "1.0.0",
    defaultPrice: "0.01", cacheTtl: 0, timeoutMs: 5_000, dataSources: ["its input"], permissions: permissions as any,
    ...(secrets ? { secrets: secrets as any } : {}),
    options: z.object({}),
    input: z.object({ n: s.number({ label: "N", help: "A number." }) }),
    output: z.object({ previous: z.number().nullable(), keys: z.array(z.string()) }),
    display: { type: "json" },
    run: body as any,
  });

const counter = agent(async (ctx, input) => {
  const previous = ((await ctx.store.get("last")) as number | undefined) ?? null;
  await ctx.store.set("last", input.n);
  await ctx.store.set(`h:${input.n}`, { n: input.n }, { ttlSeconds: 3_600 });
  return { previous, keys: await ctx.store.list({ prefix: "h:" }) };
});

describe("ctx.store", () => {
  it("is a permission of its own, left out of a manifest that does not use it", () => {
    expect(permissionsSchema.parse({})).not.toHaveProperty("store");
    expect(permissionsSchema.parse({ store: true }).store).toBe(true);
    expect(() => permissionsSchema.parse({ store: false })).toThrow();
    expect(describePermissions(permissionsSchema.parse({ store: true }))).toContain("keeps data between calls");
  });

  it("keeps values between calls (seeded, then read back), counts each write, and lists by prefix", async () => {
    const r = await runAgent(counter, { n: 7 }, { fixtures: {}, store: { last: 3, "h:3": { n: 3 } } });
    expect(r).toMatchObject({ ok: true, output: { previous: 3, keys: ["h:3", "h:7"] }, usage: { storeWrites: 2 } });
    expect(r.store).toEqual({ last: 7, "h:3": { n: 3 }, "h:7": { n: 7 } });
  });

  it("refuses an agent that did not declare it", async () => {
    const r = await runAgent(agent(async (ctx) => ctx.store.get("x"), {}), { n: 1 }, { fixtures: {} });
    expect(r).toMatchObject({ ok: false, kind: "permission" });
  });

  it("checks keys, values, TTLs and list limits before anything is sent", () => {
    expect(storeOpProblem({ op: "store.get", key: "" })?.kind).toBe("permission");
    expect(storeOpProblem({ op: "store.get", key: "x".repeat(STORE_LIMITS.maxKeyChars + 1) })?.kind).toBe("permission");
    expect(storeOpProblem({ op: "store.get", key: "line\nbreak" })?.kind).toBe("permission");
    expect(storeOpProblem({ op: "store.set", key: "a", value: "x".repeat(STORE_LIMITS.maxValueBytes) })?.kind).toBe("limit");
    expect(storeOpProblem({ op: "store.set", key: "a", value: 1, ttlSeconds: 5 })?.kind).toBe("permission");
    expect(storeOpProblem({ op: "store.set", key: "a", value: 1, ttlSeconds: 60 })).toBeNull();
    expect(storeOpProblem({ op: "store.list", limit: STORE_LIMITS.maxList + 1 })?.kind).toBe("permission");
    expect(storeOpProblem({ op: "store.list", prefix: "h:", limit: 10 })).toBeNull();
  });

  it("a value too large fails the run as a limit, and a bigint is not JSON", async () => {
    expect(await runAgent(agent(async (ctx) => ctx.store.set("big", "x".repeat(20_000))), { n: 1 }, { fixtures: {} })).toMatchObject({ ok: false, kind: "limit" });
    expect((await runAgent(agent(async (ctx) => ctx.store.set("b", 1n as any)), { n: 1 }, { fixtures: {} })).ok).toBe(false);
  });

  it("stops at the per-run ceiling", async () => {
    const r = await runAgent(agent(async (ctx) => {
      for (let i = 0; i < 101; i++) await ctx.store.get(`k${i}`);
      return { previous: null, keys: [] };
    }), { n: 1 }, { fixtures: {} });
    expect(r).toMatchObject({ ok: false, kind: "limit" });
  });

  it("never takes a secret", async () => {
    const withKey = (body: (ctx: any) => Promise<unknown>) => agent(body, { store: true, fetch: ["api.example.com"] }, { apiKey: s.secret({ label: "Key", hosts: ["api.example.com"] }) });
    expect(await runAgent(withKey(async (ctx) => ctx.store.set("k", { key: ctx.secrets.apiKey })), { n: 1 }, { fixtures: {} })).toMatchObject({ ok: false, kind: "permission" });
    expect(await runAgent(withKey(async (ctx) => ctx.store.get(`k:${ctx.secrets.apiKey}`)), { n: 1 }, { fixtures: {} })).toMatchObject({ ok: false, kind: "permission" });
  });
});

describe("MemoryStore", () => {
  it("forgets a value when its TTL ends", () => {
    let now = 0;
    const st = new MemoryStore({}, () => now);
    st.answer({ op: "store.set", key: "a", value: 1, ttlSeconds: 60 });
    st.answer({ op: "store.set", key: "b", value: 2 });
    now = 61_000;
    expect(st.answer({ op: "store.get", key: "a" })).toEqual({ handled: true, result: undefined });
    expect(st.snapshot()).toEqual({ b: 2 });
  });

  it("is full at the key and byte limits; replacing a key does not count twice", () => {
    const st = new MemoryStore();
    const big = "x".repeat(STORE_LIMITS.maxValueBytes - 10);
    const fits = Math.floor(STORE_LIMITS.maxTotalBytes / (big.length + 2));
    for (let i = 0; i < fits; i++) st.answer({ op: "store.set", key: `k${i}`, value: big });
    expect(() => st.answer({ op: "store.set", key: "one-more", value: big })).toThrow(/storage is full/);
    expect(() => st.answer({ op: "store.set", key: "k0", value: big })).not.toThrow();
    st.answer({ op: "store.delete", key: "k0" });
    expect(() => st.answer({ op: "store.set", key: "one-more", value: big })).not.toThrow();
    const many = new MemoryStore(Object.fromEntries(Array.from({ length: STORE_LIMITS.maxKeys }, (_, i) => [`k${i}`, i])));
    expect(() => many.answer({ op: "store.set", key: "extra", value: 1 })).toThrow(/storage is full/);
  });

  it("answers only store ops", () => {
    expect(new MemoryStore().answer({ op: "cache.get", key: "a" })).toEqual({ handled: false });
  });
});
