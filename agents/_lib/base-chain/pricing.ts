import { encodeFunctionData, getAddress, parseAbi, type Address } from "viem";
import { analyzeLiquidity, type LiquidityFacts, type PoolFact } from "./liquidity.js";
import { BASE } from "./network.js";
import { readAt, type BaseReader } from "./reader.js";
import { CHAINLINK_BTC_USD, CHAINLINK_ETH_USD, knownToken, type PriceMethod } from "./tokens.js";

/**
 * Prices on Base from the chain only: Chainlink feeds for ETH and BTC, a US-dollar peg for the dollar stablecoins (said so in the answer), and for every other
 * token the spot price of its DEEPEST pool against WETH or USDC. A pool thinner than MIN_POOL_USD is not trusted: the token stays unpriced rather than guessed.
 */
export const MIN_POOL_USD = 1_000;

const feedAbi = parseAbi(["function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)"]);
const v3Abi = parseAbi(["function token0() view returns (address)", "function slot0() view returns (uint160 sqrtPriceX96,int24,uint16,uint16,uint16,uint8,bool)"]);
const aeroAbi = parseAbi(["function token0() view returns (address)", "function getReserves() view returns (uint256,uint256,uint256)"]);
const erc20Abi = parseAbi(["function symbol() view returns (string)", "function name() view returns (string)", "function decimals() view returns (uint8)", "function balanceOf(address) view returns (uint256)"]);

export { erc20Abi };

export interface PriceQuote {
  usd: number;
  /** How the number was found: a Chainlink feed, an assumed 1 USD peg, or the spot price of a pool. */
  method: "chainlink" | "peg-assumed" | "uniswap-v3" | "aerodrome";
  pool?: { dex: PoolFact["dex"]; address: Address; tier: string; quote: "WETH" | "USDC"; quoteSideUsd: number };
}

/** USD price from a Chainlink feed (8 decimals), now or at a past block; undefined when it cannot be read or is not positive. */
export async function feedUsd(reader: BaseReader, feed: Address, block?: bigint): Promise<number | undefined> {
  const data = encodeFunctionData({ abi: feedAbi, functionName: "latestRoundData" });
  const out = block === undefined ? await reader.call(feed, data) : await reader.callAt(feed, data, block);
  if (!out || out.length < 2 + 64 * 5) return undefined;
  const answer = BigInt("0x" + out.slice(2 + 64, 2 + 128));
  const price = Number(answer) / 1e8;
  return price > 0 && Number.isFinite(price) ? price : undefined;
}

export const ethUsdAt = (reader: BaseReader, block?: bigint) => feedUsd(reader, CHAINLINK_ETH_USD, block);

export interface TokenMeta {
  address: Address;
  symbol: string;
  name?: string;
  decimals: number;
}

/** Name, symbol and decimals of a token: from the known list, else read from the chain; undefined when it is not an ERC-20 we can read. */
export async function tokenMeta(reader: BaseReader, address: Address): Promise<TokenMeta | undefined> {
  const known = knownToken(address);
  if (known) return { address: known.address, symbol: known.symbol, decimals: known.decimals };
  const [decimals, symbol, name] = await Promise.all([
    readAt<number>(reader, address, erc20Abi, "decimals", [], ["uint8"]),
    readAt<string>(reader, address, erc20Abi, "symbol", [], ["string"]),
    readAt<string>(reader, address, erc20Abi, "name", [], ["string"]),
  ]);
  if (decimals === undefined || Number(decimals) > 36 || typeof symbol !== "string") return undefined;
  return { address: getAddress(address), symbol: symbol.slice(0, 32), name: typeof name === "string" ? name.slice(0, 64) : undefined, decimals: Number(decimals) };
}

/** Price of `token` in units of the other side of the pool (both in whole tokens), at `block` when given. */
export async function poolSpot(reader: BaseReader, pool: PoolFact, token: { address: Address; decimals: number }, quoteDecimals: number, block?: bigint): Promise<number | undefined> {
  const abi = pool.dex === "Uniswap V3" ? v3Abi : aeroAbi;
  const token0 = await readAt<Address>(reader, pool.pool, abi, "token0", [], ["address"], block);
  if (!token0) return undefined;
  const tokenIs0 = token0.toLowerCase() === token.address.toLowerCase();
  const dec0 = tokenIs0 ? token.decimals : quoteDecimals;
  const dec1 = tokenIs0 ? quoteDecimals : token.decimals;
  let token1PerToken0: number;
  if (pool.dex === "Uniswap V3") {
    const slot = await readAt<readonly unknown[]>(reader, pool.pool, v3Abi, "slot0", [], ["uint160", "int24", "uint16", "uint16", "uint16", "uint8", "bool"], block);
    if (!slot) return undefined;
    const sqrt = Number(slot[0] as bigint) / 2 ** 96;
    token1PerToken0 = sqrt * sqrt * 10 ** (dec0 - dec1);
  } else {
    const res = await readAt<readonly unknown[]>(reader, pool.pool, aeroAbi, "getReserves", [], ["uint256", "uint256", "uint256"], block);
    if (!res) return undefined;
    const r0 = Number(res[0] as bigint) / 10 ** dec0;
    const r1 = Number(res[1] as bigint) / 10 ** dec1;
    if (!(r0 > 0)) return undefined;
    token1PerToken0 = r1 / r0;
  }
  const price = tokenIs0 ? token1PerToken0 : 1 / token1PerToken0;
  return price > 0 && Number.isFinite(price) ? price : undefined;
}

export interface QuoteOptions {
  /** A past block: the price as it was then. */
  block?: bigint;
  /** Pools already found for this token (saves a second search). */
  liquidity?: LiquidityFacts;
  /** The pool to price from (for the "then" price, the same pool as the "now" price). */
  usePool?: PoolFact;
  method?: PriceMethod;
}

/** USD price of a token, or null when there is no trustworthy way to price it. */
export async function quoteToken(reader: BaseReader, token: TokenMeta, opts: QuoteOptions = {}): Promise<PriceQuote | null> {
  const method = opts.method ?? knownToken(token.address)?.method ?? "pool";
  if (method === "chainlink-eth") {
    const usd = await feedUsd(reader, CHAINLINK_ETH_USD, opts.block);
    return usd === undefined ? null : { usd, method: "chainlink" };
  }
  if (method === "chainlink-btc") {
    const usd = await feedUsd(reader, CHAINLINK_BTC_USD, opts.block);
    return usd === undefined ? null : { usd, method: "chainlink" };
  }
  if (method === "peg-usd") return { usd: 1, method: "peg-assumed" };

  const liquidity = opts.liquidity ?? (await analyzeLiquidity(reader, token.address).catch(() => undefined));
  const candidates = opts.usePool ? [opts.usePool] : (liquidity?.pools ?? []).filter((p) => p.quoteSideUsd >= MIN_POOL_USD && !(p.dex === "Aerodrome" && p.tier === "stable"));
  for (const pool of candidates) {
    const quoteDecimals = pool.quote === "USDC" ? 6 : 18;
    const inQuote = await poolSpot(reader, pool, token, quoteDecimals, opts.block);
    if (inQuote === undefined) continue;
    const quoteUsd = pool.quote === "USDC" ? 1 : await ethUsdAt(reader, opts.block);
    if (quoteUsd === undefined) continue;
    const usd = inQuote * quoteUsd;
    if (!(usd > 0) || !Number.isFinite(usd)) continue;
    return { usd, method: pool.dex === "Uniswap V3" ? "uniswap-v3" : "aerodrome", pool: { dex: pool.dex, address: pool.pool, tier: pool.tier, quote: pool.quote, quoteSideUsd: pool.quoteSideUsd } };
  }
  return null;
}

/** USD value of a raw amount at a price, rounded to cents. */
export const usdValue = (raw: bigint, decimals: number, usd: number): number => Math.round((Number(raw) / 10 ** decimals) * usd * 100) / 100;

/** A raw amount as a plain decimal string ("1.5"), no float rounding. */
export function decimalString(raw: bigint, decimals: number): string {
  const neg = raw < 0n;
  const s = (neg ? -raw : raw).toString().padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals);
  const frac = decimals === 0 ? "" : s.slice(s.length - decimals).replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

export { BASE };
