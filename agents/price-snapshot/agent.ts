import { AgentFailure, defineAgent, s, z } from "@ownflow/agent-sdk";
import { getAddress } from "viem";
import { analyzeLiquidity } from "../_lib/base-chain/liquidity.js";
import { MIN_POOL_USD, quoteToken, tokenMeta } from "../_lib/base-chain/pricing.js";
import { BASE_CHAIN_ID, BLOCKS_PER_DAY, readerFromClient } from "../_lib/base-chain/reader.js";

/**
 * Price Snapshot: the price of a token on Base in US dollars, how it moved over the last 24 hours, and where its liquidity is. Everything is read from the
 * chain: a Chainlink feed (ETH, BTC), the assumed 1 USD peg of the dollar stablecoins, or the spot price of the token's deepest pool. A token without a pool of
 * at least $1,000 has no price here (no answer, no charge). The 24-hour figure needs a node that keeps old state; without one it is reported as unavailable.
 */
const sig = (n: number) => Number(n.toPrecision(8));

export default defineAgent({
  id: "price-snapshot",
  name: "Price Snapshot",
  description: "The price of a token on Base in US dollars, its change over 24 hours and its biggest pools, read from the chain. Data only.",
  category: "trading-data",
  version: "1.0.0",
  defaultPrice: "0.005",
  cacheTtl: { default: 30, min: 0, max: 600 },
  timeoutMs: 40_000,
  dataSources: ["Base mainnet RPC (pool and feed reads, a past block for the 24-hour change)", "Chainlink ETH/USD and BTC/USD feeds", "Uniswap v3 and Aerodrome pools"],
  permissions: { rpc: [8453] },
  legacyFlag: "FEATURE_PRICE_SNAPSHOT",
  options: z.object({
    topPools: s.number({ label: "Pools to list", help: "How many of the token's deepest pools are listed.", min: 1, max: 8, integer: true, default: 3 }),
    includeChange: s.boolean({ label: "Include the 24-hour change", help: "Reads the price as it was 24 hours ago (about 43,200 blocks). Needs a node that keeps old state.", default: true }),
  }),
  input: z.object({ token: s.address({ label: "Token", help: "The token's address on Base, e.g. 0x4200000000000000000000000000000000000006" }) }),
  check: (input) => (/^0x0{40}$/i.test(input.token) ? "token must not be the zero address" : null),
  output: z
    .object({
      token: z.object({ address: z.string(), symbol: z.string(), name: z.string().optional(), decimals: z.number() }),
      chainId: z.literal(8453),
      block: z.number(),
      priceUsd: z.number(),
      priceMethod: z.enum(["chainlink", "peg-assumed", "uniswap-v3", "aerodrome"]),
      pool: z.object({ dex: z.string(), address: z.string(), tier: z.string(), quote: z.string(), quoteSideUsd: z.number() }).nullable(),
      change24h: z.object({ percent: z.number(), priceUsdThen: z.number(), blockThen: z.number() }).nullable(),
      quoteSideLiquidityUsd: z.number(),
      topPools: z.array(z.object({ dex: z.string(), pool: z.string(), quote: z.string(), tier: z.string(), quoteSideUsd: z.number() })),
      notes: z.array(z.string()),
      sourcesUnavailable: z.array(z.string()),
    })
    .passthrough(),
  display: [
    { type: "keyValue", title: "Price", items: [{ label: "Token", path: "token.symbol" }, { label: "Price (USD)", path: "priceUsd", format: "usd" }, { label: "Priced by", path: "priceMethod" }, { label: "24h change (%)", path: "change24h.percent", format: "percent" }, { label: "Liquidity, quote side (USD)", path: "quoteSideLiquidityUsd", format: "usd" }, { label: "Block", path: "block" }] },
    { type: "table", title: "Deepest pools", rows: "topPools", columns: [{ key: "dex", label: "Venue" }, { key: "quote", label: "Quote" }, { key: "tier", label: "Fee tier" }, { key: "quoteSideUsd", label: "Quote side (USD)", format: "usd" }] },
  ],
  freeTextKeys: ["token"],
  async run(ctx, input) {
    const reader = readerFromClient(ctx.rpc(8453));
    const token = getAddress(input.token.toLowerCase());
    const { topPools: topPoolCount, includeChange } = ctx.options;
    try {
      const meta = await tokenMeta(reader, token);
      if (!meta) throw new AgentFailure("not an ERC-20 token on Base", "that address is not an ERC-20 token on Base");
      const [block, liquidity] = await Promise.all([reader.blockNumber(), analyzeLiquidity(reader, token).catch(() => undefined)]);
      if (block === undefined && !liquidity) throw new AgentFailure("the chain could not be read", "the chain could not be read right now");
      const now = await quoteToken(reader, meta, { liquidity });
      if (!now) {
        throw new AgentFailure("no trustworthy price", `no pool holding at least $${MIN_POOL_USD.toLocaleString("en-US")} of WETH or USDC was found for this token on Uniswap v3 or Aerodrome, so no price is given`);
      }

      const unavailable: string[] = [];
      if (!liquidity) unavailable.push("pool search");
      let change: { percent: number; priceUsdThen: number; blockThen: number } | null = null;
      if (includeChange && block !== undefined && block > BLOCKS_PER_DAY) {
        const blockThen = block - BLOCKS_PER_DAY;
        const poolFact = now.pool ? liquidity?.pools.find((p) => p.pool.toLowerCase() === now.pool!.address.toLowerCase()) : undefined;
        const then = await quoteToken(reader, meta, { block: blockThen, usePool: poolFact, ...(now.method === "peg-assumed" || now.method === "chainlink" ? { liquidity } : {}) });
        if (then && now.method !== "peg-assumed") change = { percent: Math.round(((now.usd - then.usd) / then.usd) * 10_000) / 100, priceUsdThen: sig(then.usd), blockThen: Number(blockThen) };
        else if (now.method === "peg-assumed") change = { percent: 0, priceUsdThen: 1, blockThen: Number(blockThen) };
        else unavailable.push("24-hour change (the node keeps no state that old)");
      }

      const notes: string[] = [];
      if (now.method === "peg-assumed") notes.push("Dollar stablecoins are valued at 1 US dollar (the peg is assumed, not measured), so their change is shown as 0.");
      const topPools = (liquidity?.pools ?? []).slice(0, topPoolCount).map((p) => ({ dex: p.dex, pool: p.pool as string, quote: p.quote as string, tier: p.tier, quoteSideUsd: p.quoteSideUsd }));
      return {
        token: { address: meta.address as string, symbol: meta.symbol, name: meta.name, decimals: meta.decimals },
        chainId: BASE_CHAIN_ID as 8453,
        block: block === undefined ? 0 : Number(block),
        priceUsd: sig(now.usd),
        priceMethod: now.method,
        pool: now.pool ? { dex: now.pool.dex as string, address: now.pool.address as string, tier: now.pool.tier, quote: now.pool.quote as string, quoteSideUsd: now.pool.quoteSideUsd } : null,
        change24h: change,
        quoteSideLiquidityUsd: liquidity?.totalQuoteSideUsd ?? 0,
        topPools,
        notes,
        sourcesUnavailable: unavailable,
      };
    } catch (e) {
      if (e instanceof AgentFailure) throw e;
      throw new AgentFailure(e instanceof Error ? e.message : "the chain could not be read", "the chain could not be read right now");
    }
  },
});
