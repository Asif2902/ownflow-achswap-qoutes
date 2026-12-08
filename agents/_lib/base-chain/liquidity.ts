import { encodeFunctionData, getAddress, parseAbi, type Abi, type Address } from "viem";
import { BASE, UNISWAP_V3_FEES } from "./network.js";
import { readOne, type Reader } from "./reader.js";

const uniFactory = parseAbi(["function getPool(address,address,uint24) view returns (address)"]);
const aeroFactory = parseAbi(["function getPool(address,address,bool) view returns (address)"]);
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)"]);
const feed = parseAbi(["function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)"]);

export interface PoolFact {
  dex: "Uniswap V3" | "Aerodrome";
  pool: Address;
  /** The other side of the pair. */
  quote: "WETH" | "USDC";
  /** Uniswap V3 fee tier in hundredths of a basis point, or Aerodrome's "volatile" / "stable". */
  tier: string;
  /** What the pool holds of the quote token, in USD (a lower bound of its depth: the token side is not priced). */
  quoteSideUsd: number;
  /** The same amount in the quote token's raw units (a decimal string): the simulation sizes its trade from it. */
  quoteSideRaw: string;
}

export interface LiquidityFacts {
  pools: PoolFact[];
  /** Sum of the quote sides, USD. */
  totalQuoteSideUsd: number;
  /** ETH/USD used for the WETH side; undefined when the feed could not be read (WETH pools are then not priced). */
  ethUsd?: number;
}

const ZERO = "0x0000000000000000000000000000000000000000";

async function poolOf(reader: Reader, factory: Address, abi: Abi, args: unknown[]): Promise<Address | undefined> {
  const pool = await readOne<Address>(reader, factory, abi, "getPool", args, "address");
  return pool && pool.toLowerCase() !== ZERO ? getAddress(pool) : undefined;
}

/** USD price of ETH from the Chainlink feed (8 decimals); undefined when it cannot be read or is not positive. */
export async function ethUsdPrice(reader: Reader): Promise<number | undefined> {
  try {
    const out = await reader.call(BASE.ethUsdFeed, encodeFunctionData({ abi: feed, functionName: "latestRoundData" }));
    if (!out || out.length < 2 + 64 * 5) return undefined;
    const answer = BigInt("0x" + out.slice(2 + 64, 2 + 128));
    const price = Number(answer) / 1e8;
    return price > 0 && Number.isFinite(price) ? price : undefined;
  } catch {
    return undefined;
  }
}

/** Finds the token's pools against WETH and USDC on Uniswap V3 and Aerodrome and measures the quote side of each. */
export async function analyzeLiquidity(reader: Reader, token: Address): Promise<LiquidityFacts> {
  const t = getAddress(token);
  const quotes = [
    { name: "WETH" as const, address: BASE.weth, decimals: 18 },
    { name: "USDC" as const, address: BASE.usdc, decimals: 6 },
  ].filter((q) => q.address.toLowerCase() !== t.toLowerCase());

  const candidates: { dex: PoolFact["dex"]; quote: (typeof quotes)[number]; tier: string; pool?: Address }[] = [];
  await Promise.all(
    quotes.flatMap((quote) => [
      ...UNISWAP_V3_FEES.map(async (fee) => candidates.push({ dex: "Uniswap V3", quote, tier: String(fee), pool: await poolOf(reader, BASE.uniswapV3Factory, uniFactory, [t, quote.address, fee]) })),
      ...[false, true].map(async (stable) => candidates.push({ dex: "Aerodrome", quote, tier: stable ? "stable" : "volatile", pool: await poolOf(reader, BASE.aerodromeFactory, aeroFactory, [t, quote.address, stable]) })),
    ]),
  );

  const ethUsd = candidates.some((c) => c.pool && c.quote.name === "WETH") ? await ethUsdPrice(reader) : undefined;
  const pools: PoolFact[] = [];
  await Promise.all(
    candidates
      .filter((c) => c.pool)
      .map(async (c) => {
        const raw = await readOne<bigint>(reader, c.quote.address, erc20, "balanceOf", [c.pool], "uint256");
        if (raw === undefined) return;
        const units = Number(raw) / 10 ** c.quote.decimals;
        const usd = c.quote.name === "USDC" ? units : ethUsd === undefined ? 0 : units * ethUsd;
        pools.push({ dex: c.dex, pool: c.pool!, quote: c.quote.name, tier: c.tier, quoteSideUsd: Math.round(usd * 100) / 100, quoteSideRaw: raw.toString() });
      }),
  );
  pools.sort((a, b) => b.quoteSideUsd - a.quoteSideUsd || a.pool.localeCompare(b.pool));
  return { pools, totalQuoteSideUsd: Math.round(pools.reduce((s, p) => s + p.quoteSideUsd, 0) * 100) / 100, ethUsd };
}
