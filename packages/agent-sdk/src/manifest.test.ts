import { describe, expect, it } from "vitest";
import { asDisplayList, defineAgent, displayProblems, flagFor, MAX_RESOURCES_BYTES, readUi, resourceKinds, s, scanOutput, scanText, schemaAtPath, toJsonSchema, toManifest, urlsOutsidePermissions, z } from "./index.js";
import { baseDef, multiDef } from "./defineAgent.test.js";

describe("the field helpers (s.*)", () => {
  const options = z.object({
    depth: s.number({ label: "Depth", help: "How deep.", default: 5, min: 1, max: 10, integer: true }),
    links: s.boolean({ label: "Keep links", help: "Keep the links.", default: true }),
    mode: s.select({ label: "Mode", help: "Pick one.", options: [{ value: "fast", label: "Fast" }, { value: "deep", label: "Deep" }], default: "fast" }),
    assets: s.list({ label: "Assets", help: "Which assets.", options: [{ value: "USDC", label: "USDC" }, { value: "WETH", label: "ETH" }], default: ["USDC"] }),
    sites: s.list({ label: "Sites", help: "Allowed sites.", default: [], max: 3 }),
    note: s.text({ label: "Note", help: "Free text.", default: "", max: 10 }),
    who: s.address({ label: "Wallet", help: "A 0x address.", optional: true }),
  });

  it("describe the fields in JSON Schema with their label and help, choices with their names, defaults and limits", () => {
    const j = toJsonSchema(options);
    expect(j.type).toBe("object");
    expect(j.properties!.depth).toMatchObject({ type: "integer", minimum: 1, maximum: 10, default: 5, "x-label": "Depth", "x-help": "How deep.", description: "How deep." });
    expect(j.properties!.links).toMatchObject({ type: "boolean", default: true, "x-label": "Keep links" });
    expect(j.properties!.mode).toMatchObject({ type: "string", enum: ["fast", "deep"], default: "fast", "x-options": [{ value: "fast", label: "Fast" }, { value: "deep", label: "Deep" }] });
    expect(j.properties!.assets).toMatchObject({ type: "array", items: { enum: ["USDC", "WETH"] }, default: ["USDC"], "x-label": "Assets" });
    expect(j.properties!.sites).toMatchObject({ type: "array", maxItems: 3 });
    expect(j.properties!.who!["x-label"]).toBe("Wallet");
    expect(j.required ?? []).not.toContain("depth"); // has a default
    expect(JSON.stringify(j)).not.toContain("\u0001"); // the hidden marker never leaks
    expect(readUi("plain text")).toBeUndefined();
  });

  it("accept the text a query string carries, and refuse what is out of range", () => {
    expect(options.parse({})).toMatchObject({ depth: 5, links: true, mode: "fast", assets: ["USDC"], sites: [], note: "" });
    expect(options.parse({ depth: "7", links: "false", assets: "USDC, WETH", sites: "a.com,b.com" })).toMatchObject({ depth: 7, links: false, assets: ["USDC", "WETH"], sites: ["a.com", "b.com"] });
    for (const bad of [{ depth: "0" }, { depth: 11 }, { depth: 2.5 }, { depth: "abc" }, { links: "maybe" }, { mode: "slow" }, { assets: "DOGE" }, { sites: "a,b,c,d" }, { note: "x".repeat(11) }, { who: "0x123" }]) {
      expect(options.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("a field without a default is required", () => {
    const j = toJsonSchema(z.object({ token: s.address({ label: "Token", help: "The token." }), n: s.number({ label: "N", help: "n", optional: true }) }));
    expect(j.required).toEqual(["token"]);
  });
});

describe("resources: the owner's data, validated and capped", () => {
  const A = "0x4200000000000000000000000000000000000006";
  const B = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const resources = z.object({
    glossary: s.glossary({ label: "Glossary", help: "Terms.", default: [], max: 3 }),
    tokens: s.tokenList({ label: "Tokens", help: "Tokens on Base.", default: [], max: 2 }),
    sites: s.urlList({ label: "Sites", help: "Pages.", default: [], max: 2 }),
    notes: s.longText({ label: "Notes", help: "Background.", default: "", max: 20 }),
  });

  it("a glossary is pairs, or 'term = meaning' lines; terms are unique without regard to case; the size is capped", () => {
    expect(resources.parse({ glossary: [{ term: "TVL", meaning: "total value locked" }] }).glossary).toEqual([{ term: "TVL", meaning: "total value locked" }]);
    expect(resources.parse({ glossary: "TVL = total value locked\n\nAPY = yearly rate" }).glossary).toEqual([{ term: "TVL", meaning: "total value locked" }, { term: "APY", meaning: "yearly rate" }]);
    for (const bad of [[{ term: "A", meaning: "x" }, { term: "a", meaning: "y" }], "no equals sign here", [{ term: "", meaning: "x" }], [{ term: "x".repeat(81), meaning: "m" }], [{ term: "t", meaning: "m".repeat(201) }], Array.from({ length: 4 }, (_, i) => ({ term: `t${i}`, meaning: "m" }))]) {
      expect(resources.safeParse({ glossary: bad }).success, JSON.stringify(bad)).toBe(false);
    }
    expect(toJsonSchema(z.object({ g: s.glossary({ label: "G", help: "g", max: 5_000 }) })).properties!.g).toMatchObject({ "x-kind": "glossary", "x-max": 200 }); // the platform cap is 200 whatever is asked
  });

  it("a token list is checksummed, deduplicated, never the zero address, and capped; lines and commas are accepted", () => {
    expect(resources.parse({ tokens: [A.toLowerCase(), B] }).tokens).toEqual([A, B]);
    expect(resources.parse({ tokens: [A, A.toLowerCase()] }).tokens).toEqual([A]); // the same token twice is one
    expect(resources.parse({ tokens: `${A}\n${B}` }).tokens).toEqual([A, B]);
    for (const bad of [["0x123"], ["0x0000000000000000000000000000000000000000"], ["hello"], [A, B, "0x4200000000000000000000000000000000000007"]]) expect(resources.safeParse({ tokens: bad }).success, JSON.stringify(bad)).toBe(false);
  });

  it("a URL list holds only https URLs without a password, deduplicated and capped", () => {
    expect(resources.parse({ sites: ["https://example.com/a", "https://example.com/a"] }).sites).toEqual(["https://example.com/a"]);
    expect(resources.parse({ sites: "https://a.example.com\nhttps://b.example.com" }).sites).toHaveLength(2);
    for (const bad of [["http://example.com"], ["https://user:pw@example.com"], ["ftp://example.com"], ["https://localhost"], ["nope"], ["https://a.example.com", "https://b.example.com", "https://c.example.com"]]) expect(resources.safeParse({ sites: bad }).success, JSON.stringify(bad)).toBe(false);
  });

  it("a long text is capped, and the editor kind of each field is in the schema", () => {
    expect(resources.safeParse({ notes: "x".repeat(21) }).success).toBe(false);
    expect(s.longText({ label: "N", help: "n", max: 99_999 }).safeParse("x".repeat(20_001)).success).toBe(false); // the hard cap is 20,000
    const schema = toJsonSchema(resources);
    expect(resourceKinds(schema)).toEqual({ glossary: "glossary", tokens: "tokenList", sites: "urlList", notes: "longText" });
    expect(schema.properties!.notes).toMatchObject({ "x-kind": "longText", "x-max": 20, "x-label": "Notes" });
    expect(MAX_RESOURCES_BYTES).toBe(65_536);
  });

  it("finds the URLs whose host the agent did not declare", () => {
    const perms = { rpc: [], fetch: ["example.com"], llm: false as const };
    expect(urlsOutsidePermissions(["https://example.com/a", "https://api.example.com/b", "https://evil.org/c"], perms)).toEqual(["https://evil.org/c"]);
    expect(urlsOutsidePermissions(["https://anything.org"], { ...perms, fetch: "any-public" })).toEqual([]);
    expect(urlsOutsidePermissions(["https://example.com"], { ...perms, fetch: [] })).toEqual(["https://example.com"]);
    expect(urlsOutsidePermissions(["not a url"], perms)).toEqual(["not a url"]);
  });
});

describe("the manifest", () => {
  const agent = defineAgent({
    ...baseDef(),
    permissions: { rpc: [8453], llm: { maxInputChars: 5_000 } },
    cacheTtl: { default: 30, min: 5, max: 300 },
    resources: z.object({ glossary: s.glossary({ label: "Glossary", help: "Terms.", default: [] }) }),
    output: z.object({ result: z.number(), pools: z.array(z.object({ dex: z.string(), tvlUsd: z.number() })), info: z.object({ feeTier: z.string() }) }),
    display: [
      { type: "keyValue", items: [{ label: "Result", path: "result" }, { label: "Fee", path: "info.feeTier" }] },
      { type: "table", rows: "pools", columns: [{ key: "dex", label: "DEX" }, { key: "tvlUsd", label: "TVL", format: "usd" }] },
    ],
    freeTextKeys: ["pools"],
    presets: [{ id: "pro", name: "Pro", description: "Precise settings.", options: { factor: 4 }, prompt: { style: "technical" }, ai: { tier: "best" } }],
  } as never);
  const manifest = toManifest(agent, { readme: "# Demo", icon: "<svg/>", contentHash: "abc", flag: flagFor(agent.id) });

  it("is generated from the definition: identity, price in raw units, freshness range, permissions as badges, groups and commands as JSON Schema", () => {
    expect(manifest).toMatchObject({
      manifestVersion: 2, id: "demo-agent", version: "1.2.3", name: "Demo Agent", category: "utility", defaultPriceRaw: "10000", cacheTtl: { default: 30, min: 5, max: 300 }, timeoutMs: 5_000,
      usesLlm: true, llmRequired: false, maxLlmInputChars: 5_000, flag: "FEATURE_AGENT_DEMO_AGENT", legacyFlag: null, readme: "# Demo", icon: "<svg/>", contentHash: "abc", freeTextKeys: ["pools"], defaultCommand: "default", maxResourcesBytes: 65_536,
    });
    expect(manifest.permissionBadges).toEqual(["reads Base", "can use a language model"]);
    expect(manifest.options.properties!.factor).toMatchObject({ default: 2, minimum: 1, maximum: 10, "x-label": "Factor" });
    expect(manifest.resources.properties!.glossary).toMatchObject({ "x-kind": "glossary", "x-label": "Glossary" });
    expect(manifest.commands).toHaveLength(1);
    expect(manifest.commands[0]).toMatchObject({ name: "default", defaultPriceRaw: "10000" });
    expect(manifest.commands[0]!.inputSchema.properties!.value).toMatchObject({ type: "number", "x-label": "Value" });
    expect(manifest.commands[0]!.outputSchema.properties!.pools).toMatchObject({ type: "array" });
    expect(manifest.commands[0]!.display).toHaveLength(2);
    expect(JSON.parse(JSON.stringify(manifest))).toEqual(manifest); // plain JSON: no code, no bigint
  });

  it("carries the presets, the standard groups' limits, and the AI groups ONLY for an agent with a model", () => {
    expect(manifest.presets).toEqual([{ id: "pro", name: "Pro", description: "Precise settings.", options: { factor: 4 }, resources: {}, prompt: { style: "technical" }, ai: { tier: "best" } }]);
    expect(manifest.standard).toMatchObject({ tagsMax: 5, tagMax: 20, nameMax: 60, descriptionMax: 400 });
    expect(manifest.standard.icons).toContain("wallet");
    expect(manifest.ai!.tiers.map((t) => t.id)).toEqual(["fast", "default", "best"]);
    expect(manifest.ai!.prompt).toMatchObject({ styles: ["plain", "formal", "friendly", "technical"], lengths: ["short", "medium", "long"], limits: { persona: 300, focus: 300, extra: 1_500 } });
    const plain = toManifest(defineAgent(baseDef() as never), { readme: "", icon: "", contentHash: "", flag: "F" });
    expect(plain.ai).toBeNull();
    expect(plain.usesLlm).toBe(false);
  });

  it("lists every command of a multi-command agent with its own schemas and price", () => {
    const m = toManifest(defineAgent(multiDef() as never), { readme: "", icon: "", contentHash: "", flag: "F" });
    expect(m.defaultCommand).toBeNull();
    expect(m.commands.map((c) => [c.name, c.defaultPriceRaw])).toEqual([["quick", "10000"], ["deep", "50000"]]);
    expect(m.commands[1]!.outputSchema.properties).toHaveProperty("detail");
  });

  it("names the environment flag of an agent after its id", () => {
    expect(flagFor("pool-inspector")).toBe("FEATURE_AGENT_POOL_INSPECTOR");
    expect(flagFor("translator")).toBe("FEATURE_AGENT_TRANSLATOR");
  });

  it("finds a display path in the output schema, through objects and into array rows", () => {
    const out = manifest.commands[0]!.outputSchema;
    expect(schemaAtPath(out, "info.feeTier")).toMatchObject({ type: "string" });
    expect(schemaAtPath(out, "pools")).toMatchObject({ type: "array" });
    expect(schemaAtPath(out, "nope")).toBeUndefined();
    expect(displayProblems(manifest.commands[0]!.display, out)).toEqual([]);
  });

  it("reports a display that reads something the output does not have", () => {
    const bad = asDisplayList([
      { type: "keyValue", items: [{ label: "X", path: "missing.thing" }] },
      { type: "table", rows: "result", columns: [{ key: "a", label: "A" }] },
      { type: "table", rows: "pools", columns: [{ key: "nope", label: "N" }] },
      { type: "grade", grade: "grade" },
    ]);
    const problems = displayProblems(bad, manifest.commands[0]!.outputSchema).join(" | ");
    expect(problems).toContain('"missing.thing" is not in the output schema');
    expect(problems).toContain('"result" is not an array');
    expect(problems).toContain('column "nope" is not in the rows of "pools"');
    expect(problems).toContain('"grade" is not in the output schema');
  });
});

describe("the wording rule", () => {
  it("refuses recommendations, calls to act, forecasts and promises", () => {
    for (const bad of ["You should buy this token.", "We recommend this pool.", "Price will rise tomorrow.", "A good trade right now.", "This looks bullish.", "A safe bet.", "Buy now before it is late.", "Strong buy.", "Price target of 5 USD.", "Guaranteed returns.", "100x potential"]) {
      expect(scanText(bad), bad).not.toEqual([]);
    }
  });

  it("allows the plain vocabulary of the data and disclaimers", () => {
    for (const ok of ["Sell tax 5%, buy tax 0%.", "The pool holds 1,200 WETH and 3.1M USDC.", "Swap 1 ETH for 3,400 USDC; price impact 0.02%.", "Supply APY 3.4%, borrow APY 5.1%.", "Not investment advice, not a prediction, not a guarantee.", "No advice, no recommendations.", "This is not a recommendation and never a price target."]) {
      expect(scanText(ok), ok).toEqual([]);
    }
  });

  it("scans every string of an output, except the keys that hold other people's words", () => {
    const out = { a: "fine", b: { c: ["ok", "this is bullish"] }, token: { name: "Moon Safe Bet" } };
    expect(scanOutput(out)).toEqual([{ path: "b.c[1]", phrase: "bullish" }, { path: "token.name", phrase: "safe bet" }]);
    expect(scanOutput(out, ["token"])).toEqual([{ path: "b.c[1]", phrase: "bullish" }]);
  });
});
