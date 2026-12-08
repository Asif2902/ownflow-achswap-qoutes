import type { Address } from "viem";
import { describe, expect, it } from "vitest";
import { executeAgent, scanOutput } from "@ownflow/agent-sdk";
import agent from "../agent.js";
import { FakeBase } from "../../_lib/base-chain/testing/fakeBase.js";
import { readerBackend } from "../../_lib/base-chain/testing/backend.js";
import { addr, setFeeds, setToken, setV3Pool } from "../../_lib/base-chain/testing/world.js";
import { BLOCKS_PER_DAY } from "../../_lib/base-chain/reader.js";
import { KNOWN_TOKENS } from "../../_lib/base-chain/tokens.js";

const tok = (s: string) => KNOWN_TOKENS.find((t) => t.symbol === s)!.address;
const WETH = tok("WETH"), USDC = tok("USDC"), DEGEN = tok("DEGEN");
const NOW = 30_000_000n;
const THEN = NOW - BLOCKS_PER_DAY;

/** ETH is 3,000 now and was 2,900 a day ago. WETH has a $5M USDC pool; DEGEN has a $1.5M WETH pool at $0.002 (was 1.2e6 per WETH-raw a day ago). */
function world() {
  const f = new FakeBase();
  f.block = NOW;
  setFeeds(f, { eth: 3_000, btc: 90_000, ethThen: { block: THEN, usd: 2_900 } });
  setV3Pool(f, { token: WETH, quote: USDC, fee: 500, pool: addr(0xe7), token0: WETH, ratio: 3_000e-12, quoteBalance: 5_000_000n * 10n ** 6n });
  setV3Pool(f, { token: DEGEN, quote: WETH, fee: 3_000, pool: addr(0xde9), token0: WETH, ratio: 1.5e6, quoteBalance: 500n * 10n ** 18n, then: { block: THEN, ratio: 1.2e6 } });
  return f;
}
/** Runs the agent for `token` on a scripted chain, through the pipeline the platform uses. */
const run = (f: FakeBase, token: Address, options: Record<string, unknown> = {}) =>
  executeAgent(agent, { token }, { settings: { options }, backend: readerBackend(f), now: () => new Date("2027-01-15T08:00:00.000Z") });
const ok = async (f: FakeBase, token: Address, options: Record<string, unknown> = {}) => {
  const r = await run(f, token, options);
  if (!r.ok) throw new Error(`expected an answer: ${r.reason}`);
  return r.output as any;
};

describe("Price Snapshot", () => {

  it("prices WETH from Chainlink, with the 24-hour change from the feed's own past value, and lists its pools", async () => {
    const o = await ok(world(), WETH);
    expect(o.token).toMatchObject({ symbol: "WETH", decimals: 18 });
    expect(o).toMatchObject({ priceUsd: 3_000, priceMethod: "chainlink", block: 30_000_000, chainId: 8453 });
    expect(o.change24h).toEqual({ percent: 3.45, priceUsdThen: 2_900, blockThen: Number(THEN) });
    expect(o.topPools).toEqual([{ dex: "Uniswap V3", pool: expect.any(String), quote: "USDC", tier: "500", quoteSideUsd: 5_000_000 }]);
    expect(o.quoteSideLiquidityUsd).toBe(5_000_000);
    expect(o.sourcesUnavailable).toEqual([]);
  });

  it("prices a token without a feed from its deepest pool, and the change from the SAME pool a day ago (and the ETH price of that day)", async () => {
    const o = await ok(world(), DEGEN);
    // now: 1 / 1.5e6 WETH x 3,000 = 0.002. then: 1 / 1.2e6 x 2,900 = 0.0024167
    expect(o.priceUsd).toBeCloseTo(0.002, 6);
    expect(o.priceMethod).toBe("uniswap-v3");
    expect(o.pool).toMatchObject({ dex: "Uniswap V3", quote: "WETH", tier: "3000", quoteSideUsd: 1_500_000 });
    expect(o.change24h.priceUsdThen).toBeCloseTo(0.0024167, 6);
    expect(o.change24h.percent).toBeCloseTo(-17.24, 1);
  });

  it("every answer carries its sources and a timestamp, and its words are data only", async () => {
    const o = await ok(world(), DEGEN);
    expect(o.asOf).toBe("2027-01-15T08:00:00.000Z");
    expect(o.sources.length).toBeGreaterThan(0);
    expect(scanOutput(o, agent.freeTextKeys ?? [])).toEqual([]);
  });

  it("a node that keeps no old state still gives the price: the change is reported as unavailable, never invented", async () => {
    const f = world();
    f.archive = false;
    const o = await ok(f, DEGEN);
    expect(o.priceUsd).toBeCloseTo(0.002, 6);
    expect(o.change24h).toBeNull();
    expect(o.sourcesUnavailable.join(" ")).toContain("24-hour change");
  });

  it("the 24-hour change can be switched off (then nothing is asked of the past)", async () => {
    const f = world();
    const o = await ok(f, DEGEN, { includeChange: false });
    expect(o.change24h).toBeNull();
    expect(o.sourcesUnavailable).toEqual([]);
  });

  it("a dollar stablecoin is valued at 1 USD by assumption, and the answer says so", async () => {
    const o = await ok(world(), USDC);
    expect(o).toMatchObject({ priceUsd: 1, priceMethod: "peg-assumed", change24h: { percent: 0 } });
    expect(o.notes.join(" ")).toContain("assumed");
  });

  it("lists as many pools as the owner chose", async () => {
    const f = world();
    setV3Pool(f, { token: DEGEN, quote: USDC, fee: 10_000, pool: addr(0xde8), token0: DEGEN, ratio: 0.002e-12, quoteBalance: 40_000n * 10n ** 6n });
    const two = await ok(f, DEGEN, { topPools: 2 });
    expect(two.topPools).toHaveLength(2);
    expect(two.topPools[0].quoteSideUsd).toBeGreaterThan(two.topPools[1].quoteSideUsd); // deepest first
    const one = await ok(f, DEGEN, { topPools: 1 });
    expect(one.topPools).toHaveLength(1);
  });

  it("a token with no pool of at least $1,000 gets NO price and no charge, with a reason", async () => {
    const f = world();
    const lonely = addr(0x1010);
    setToken(f, lonely, "LONELY", 18);
    const r = await run(f, lonely);
    expect(r).toMatchObject({ ok: false, publicReason: expect.stringContaining("$1,000") });
    const thin = addr(0x1011);
    setToken(f, thin, "THIN", 18);
    setV3Pool(f, { token: thin, quote: USDC, fee: 500, pool: addr(0x1012), token0: thin, ratio: 1e-12, quoteBalance: 500n * 10n ** 6n }); // $500
    expect(await run(f, thin)).toMatchObject({ ok: false });
  });

  it("an address that is not a token and a chain that cannot be read give no answer", async () => {
    const f = world();
    expect(await run(f, addr(0x2020))).toMatchObject({ ok: false, publicReason: expect.stringContaining("not an ERC-20") });
    const down = world();
    down.failAll = true;
    expect(await run(down, WETH)).toMatchObject({ ok: false });
  });

  it("keeps no cache of its own (the platform caches by the instance's freshness setting) and declares a freshness range", () => {
    expect(agent.cacheTtl).toEqual({ default: 30, min: 0, max: 600 });
  });

  it("refuses what is not an address, the zero address, and settings out of range", async () => {
    const input = agent.commands.default.input;
    for (const bad of [{}, { token: "hello" }, { token: "0x123" }]) expect(input.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    expect(await executeAgent(agent, { token: "0x0000000000000000000000000000000000000000" }, { settings: {}, backend: readerBackend(new FakeBase()) })).toMatchObject({ ok: false, kind: "refused" });
    expect(agent.options.safeParse({ topPools: 0 }).success).toBe(false);
    expect(agent.options.safeParse({ topPools: 9 }).success).toBe(false);
    expect(agent.options.safeParse({}).success).toBe(true);
  });
});
