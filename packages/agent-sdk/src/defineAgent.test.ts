import { describe, expect, it } from "vitest";
import { defineAgent, InvalidAgentError, isAgentDefinition, parsePriceRaw, s, z } from "./index.js";

/** A valid single-command agent, as a plain object (tests change one field at a time). */
export const baseDef = () => ({
  id: "demo-agent",
  name: "Demo Agent",
  description: "Returns a number it was given, for tests of the SDK.",
  category: "utility" as const,
  version: "1.2.3",
  defaultPrice: "0.01",
  cacheTtl: 30,
  timeoutMs: 5_000,
  dataSources: ["Nothing: it echoes its input"],
  options: z.object({ factor: s.number({ label: "Factor", help: "Multiplies the value.", default: 2, min: 1, max: 10, integer: true }) }),
  input: z.object({ value: s.number({ label: "Value", help: "A number to multiply." }) }),
  output: z.object({ result: z.number() }),
  display: { type: "keyValue" as const, items: [{ label: "Result", path: "result", format: "number" as const }] },
  run: async (_ctx: unknown, input: { value: number }) => ({ result: input.value }),
});

/** A valid multi-command agent. */
export const multiDef = () => {
  const { input: _i, output: _o, display: _d, run: _r, ...rest } = baseDef();
  void [_i, _o, _d, _r];
  return {
    ...rest,
    id: "multi-agent",
    commands: {
      quick: { description: "A quick look.", input: z.object({ value: s.number({ label: "Value", help: "A number." }) }), output: z.object({ result: z.number() }), display: { type: "json" as const } },
      deep: { description: "A deeper look, dearer.", input: z.object({ value: s.number({ label: "Value", help: "A number." }) }), output: z.object({ result: z.number(), detail: z.string() }), display: { type: "json" as const }, defaultPrice: "0.05" },
    },
    run: async (_ctx: unknown, command: string, input: { value: number }) => (command === "deep" ? { result: input.value, detail: "d" } : { result: input.value }),
  };
};

const problemsOf = (def: unknown): string => {
  try {
    defineAgent(def as never);
    return "";
  } catch (e) {
    expect(e).toBeInstanceOf(InvalidAgentError);
    return (e as Error).message;
  }
};

describe("defineAgent: a single-command agent", () => {
  it("accepts a complete definition and returns it frozen, marked, with defaults filled in and the price in raw units", () => {
    const a = defineAgent(baseDef() as never);
    expect(isAgentDefinition(a)).toBe(true);
    expect(Object.isFrozen(a)).toBe(true);
    expect(a.permissions).toEqual({ rpc: [], fetch: [], llm: false });
    expect(a.defaultPriceRaw).toBe(10_000n);
    expect(a.cacheTtl).toEqual({ default: 30, min: 30, max: 30 });
    expect(a.sdkVersion).toBe("2.0.0");
    expect(Object.keys(a.commands)).toEqual(["default"]);
    expect(a.defaultCommand).toBe("default");
    expect(a.commands.default).toMatchObject({ defaultPriceRaw: 10_000n, description: a.description });
    expect(a.presets).toEqual([]);
    expect(isAgentDefinition({ id: "x" })).toBe(false);
  });

  it("refuses a definition that is wrong, naming every problem at once", () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ id: "Bad_Id" }, "id must be kebab-case"],
      [{ id: "ab" }, "id must be kebab-case"],
      [{ name: "" }, "name must be"],
      [{ description: "short" }, "description must be"],
      [{ category: "memes" }, "category must be one of"],
      [{ version: "1.0" }, "version must be semver"],
      [{ version: "v1.0.0" }, "version must be semver"],
      [{ defaultPrice: "0.0001" }, "defaultPrice must be between"],
      [{ defaultPrice: "9" }, "defaultPrice must be between"],
      [{ defaultPrice: "cheap" }, "defaultPrice must be a USDC amount"],
      [{ defaultPrice: undefined }, "defaultPrice must be a USDC amount"],
      [{ cacheTtl: -1 }, "cacheTtl must be"],
      [{ cacheTtl: 1.5 }, "cacheTtl must be"],
      [{ cacheTtl: { default: 30, min: 40, max: 50 } }, "min <= default <= max"],
      [{ timeoutMs: 10 }, "timeoutMs must be"],
      [{ timeoutMs: 600_000 }, "timeoutMs must be"],
      [{ dataSources: [] }, "dataSources must list"],
      [{ options: {} }, "options must be a plain z.object"],
      [{ options: z.object({ a: z.string() }).refine(() => true) }, "options must be a plain z.object"],
      [{ resources: z.string() }, "resources must be a plain z.object"],
      [{ input: undefined }, "input must be a plain z.object"],
      [{ input: z.string() }, "input must be a plain z.object"],
      [{ output: "x" }, "output must be a zod schema"],
      [{ run: undefined }, "run must be a function"],
      [{ check: 5 }, "check must be a function"],
      [{ permissions: { rpc: [1] } }, "permissions.rpc"],
      [{ permissions: { fetch: ["*"] } }, "permissions.fetch"],
      [{ permissions: { llm: true } }, "permissions.llm"],
      [{ permissions: { shell: true } }, "permissions"],
      [{ permissions: { providers: ["my-own-api"] } }, "permissions.providers"],
      [{ display: { type: "chart" } }, "display"],
      [{ display: { type: "table", rows: "pools", columns: [] } }, "display"],
      [{ freeTextKeys: "name" }, "freeTextKeys must be"],
      [{ legacyFlag: "flag" }, "legacyFlag must look like"],
    ];
    for (const [over, word] of cases) expect(problemsOf({ ...baseDef(), ...over }), JSON.stringify(over)).toContain(word);
    expect(problemsOf({ ...baseDef(), id: "X", version: "nope", cacheTtl: -5 })).toMatch(/id must be[\s\S]*version must be[\s\S]*cacheTtl must be/);
  });

  it("accepts the permissions an agent really needs and a freshness range", () => {
    const a = defineAgent({ ...baseDef(), permissions: { rpc: [8453], fetch: ["api.gopluslabs.io"], llm: { maxInputChars: 12_000, required: true } }, cacheTtl: { default: 30, min: 5, max: 300 } } as never);
    expect(a.permissions).toEqual({ rpc: [8453], fetch: ["api.gopluslabs.io"], llm: { maxInputChars: 12_000, required: true } });
    expect(a.cacheTtl).toEqual({ default: 30, min: 5, max: 300 });
    expect(defineAgent({ ...baseDef(), permissions: { fetch: "any-public" } } as never).permissions.fetch).toBe("any-public");
  });

  it("reads a price in USDC with up to six decimals", () => {
    expect(parsePriceRaw("0.001")).toBe(1_000n);
    expect(parsePriceRaw("5")).toBe(5_000_000n);
    expect(parsePriceRaw("0.123456")).toBe(123_456n);
    expect(parsePriceRaw("12.5")).toBe(12_500_000n);
    for (const bad of ["", "-1", "1e3", "0.1234567", "abc", "100"]) expect(parsePriceRaw(bad), bad).toBeUndefined();
  });
});

describe("defineAgent: commands", () => {
  it("an agent with several commands has no default command, and each command has its own price (the agent's price unless it names one)", () => {
    const a = defineAgent(multiDef() as never);
    expect(Object.keys(a.commands)).toEqual(["quick", "deep"]);
    expect(a.defaultCommand).toBeNull();
    expect(a.commands.quick!.defaultPriceRaw).toBe(10_000n);
    expect(a.commands.deep!.defaultPriceRaw).toBe(50_000n);
    expect(a.commands.deep!.display).toEqual([{ type: "json" }]);
  });

  it("an agent with one command in the commands form has that command as the default", () => {
    const m = multiDef();
    const a = defineAgent({ ...m, commands: { only: m.commands.quick } } as never);
    expect(a.defaultCommand).toBe("only");
  });

  it("refuses: no commands, too many, a bad name, a bad price, input at the top as well, a command without a plain object input", () => {
    const m = multiDef();
    expect(problemsOf({ ...m, commands: {} })).toContain("at least one command");
    const many = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`c${i}`, m.commands.quick]));
    expect(problemsOf({ ...m, commands: many })).toContain("at most 6 commands");
    expect(problemsOf({ ...m, commands: { "Bad Name": m.commands.quick } })).toContain("a command name is kebab-case");
    expect(problemsOf({ ...m, commands: { ok: { ...m.commands.quick, defaultPrice: "9" } } })).toContain("commands.ok: defaultPrice must be between");
    expect(problemsOf({ ...m, input: z.object({}) })).toContain("declares input, output and display inside each command");
    expect(problemsOf({ ...m, commands: { ok: { ...m.commands.quick, input: z.string() } } })).toContain("commands.ok: input must be a plain z.object");
    expect(problemsOf({ ...m, commands: { ok: { ...m.commands.quick, description: "x" } } })).toContain("commands.ok: description must be");
  });
});

describe("defineAgent: presets", () => {
  const withPresets = (presets: unknown[], over: Record<string, unknown> = {}) => ({ ...baseDef(), presets, ...over });
  const ok = { id: "beginner", name: "Beginner-friendly", description: "Gentle defaults for newcomers.", options: { factor: 3 } };

  it("keeps a preset that the agent's own settings accept", () => {
    const a = defineAgent(withPresets([ok]) as never);
    expect(a.presets).toEqual([{ ...ok, resources: {} }]);
  });

  it("refuses a preset that sets what the agent would not accept, a duplicate, a bad shape, or a model setting on an agent without a model", () => {
    expect(problemsOf(withPresets([{ ...ok, options: { factor: 99 } }]))).toContain("presets.beginner: options: factor");
    expect(problemsOf(withPresets([{ ...ok, options: { factor: "x" } }]))).toContain("presets.beginner: options");
    expect(problemsOf(withPresets([ok, ok]))).toContain("id is used twice");
    expect(problemsOf(withPresets([{ ...ok, id: "Not Kebab" }]))).toContain("id must be kebab-case");
    expect(problemsOf(withPresets([{ ...ok, name: "" }]))).toContain("name must be");
    expect(problemsOf(withPresets([{ ...ok, resources: { nope: 1 } }]))).toBe(""); // unknown resource keys are stripped by zod, as for any settings
    expect(problemsOf(withPresets([{ ...ok, prompt: { style: "plain" } }]))).toContain("only apply to an agent with permissions.llm");
    expect(problemsOf(withPresets([{ ...ok, ai: { tier: "fast" } }]))).toContain("only apply to an agent with permissions.llm");
    expect(problemsOf(withPresets(Array.from({ length: 7 }, (_, i) => ({ ...ok, id: `p${i}` }))))).toContain("at most 6");
  });

  it("an agent with a model may ship prompt and tier presets, and they are checked against the prompt fields and the tiers", () => {
    const llm = { permissions: { llm: { maxInputChars: 2_000 } } };
    const good = { id: "pro", name: "Pro", description: "Precise and technical.", prompt: { style: "technical", length: "medium", persona: "A careful analyst." }, ai: { tier: "best" } };
    expect(defineAgent(withPresets([good], llm) as never).presets).toHaveLength(1);
    expect(problemsOf(withPresets([{ ...good, prompt: { style: "rude" } }], llm))).toContain("presets.pro: prompt");
    expect(problemsOf(withPresets([{ ...good, prompt: { persona: "x".repeat(301) } }], llm))).toContain("presets.pro: prompt");
    expect(problemsOf(withPresets([{ ...good, ai: { tier: "huge" } }], llm))).toContain('ai must be { tier: "fast" | "default" | "best" }');
  });
});
