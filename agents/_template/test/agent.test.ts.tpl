import { fileURLToPath } from "node:url";
import { runAgent } from "@ownflow/agent-sdk/testing";
import { describe, expect, it } from "vitest";
import agent from "../agent.js";

const fixtures = fileURLToPath(new URL("./fixtures", import.meta.url));
const NOW = () => new Date("2026-11-25T10:00:00Z");

/**
 * Tests run the agent exactly as the platform does, against RECORDED responses (no network): `runAgent` checks settings, input, the output schema and the
 * wording rule, and stamps sources and asOf. For an agent that reads the chain or the web, record fixtures from a live run once:
 *   pnpm agent:record __ID__ '{"text":"..."}'
 */
describe("__ID__", () => {
  it("counts words, characters and lines", async () => {
    const r = await runAgent(agent, { text: "one two\nthree\n\nfour" }, { fixtures, now: NOW });
    expect(r).toMatchObject({ ok: true, output: { words: 4, characters: 19, lines: 3, asOf: NOW().toISOString() } });
  });

  it("counts blank lines when the owner asks for it", async () => {
    const r = await runAgent(agent, { text: "a\n\nb" }, { fixtures, settings: { options: { countBlankLines: true } }, now: NOW });
    expect(r).toMatchObject({ ok: true, output: { lines: 3 } });
  });

  it("refuses input that is empty or too long, before running", async () => {
    expect(await runAgent(agent, { text: "" }, { fixtures })).toMatchObject({ ok: false, kind: "invalid-input" });
    expect(await runAgent(agent, { text: "x".repeat(5_001) }, { fixtures })).toMatchObject({ ok: false, kind: "invalid-input" });
  });

  it("makes no outside call (it declared no permissions)", async () => {
    const r = await runAgent(agent, { text: "hello" }, { fixtures });
    expect(r.ops.filter((o) => o.op === "rpc.request" || o.op === "fetch" || o.op === "llm.complete")).toEqual([]);
  });
});
