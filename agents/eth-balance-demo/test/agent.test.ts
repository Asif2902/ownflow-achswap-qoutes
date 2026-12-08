import { fileURLToPath } from "node:url";
import { runAgent } from "@ownflow/agent-sdk/testing";
import { describe, expect, it } from "vitest";
import agent from "../agent.js";

const fixtures = fileURLToPath(new URL("./fixtures", import.meta.url));
const NOW = () => new Date("2026-12-08T10:00:00Z");
const WETH = "0x4200000000000000000000000000000000000006"; // recorded in fixtures/recorded.json

describe("eth-balance-demo", () => {
  it("returns the ETH balance of an address", async () => {
    const r = await runAgent(agent, { address: WETH }, { fixtures, now: NOW });
    expect(r).toMatchObject({ ok: true, output: { address: WETH } });
    if (r.ok) expect(typeof r.output.balanceEth).toBe("number");
  });

  it("refuses an input that is not an address, before running", async () => {
    expect(await runAgent(agent, { address: "not-an-address" }, { fixtures })).toMatchObject({ ok: false, kind: "invalid-input" });
  });
});
