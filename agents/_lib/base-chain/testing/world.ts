import type { Address } from "viem";
import { BASE } from "../network.js";
import { FEED_SIG, FEED_TYPES, feedAnswer, sqrtPriceX96, type FakeBase } from "./fakeBase.js";
import { CHAINLINK_BTC_USD, CHAINLINK_ETH_USD } from "../tokens.js";

/** Building blocks for a scripted Base in the template tests (a token, a balance, a feed, a Uniswap v3 pool). */

export const ZERO = "0x0000000000000000000000000000000000000000" as Address;
export const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;

export function setToken(f: FakeBase, token: Address, symbol: string, decimals: number, name = symbol) {
  f.on(token, "decimals()", [], ["uint8"], [decimals]).on(token, "symbol()", [], ["string"], [symbol]).on(token, "name()", [], ["string"], [name]);
}

export function setBalance(f: FakeBase, token: Address, holder: Address, raw: bigint) {
  f.on(token, "balanceOf(address)", [holder], ["uint256"], [raw]);
}

export function setFeeds(f: FakeBase, o: { eth?: number; btc?: number; ethThen?: { block: bigint; usd: number }; btcThen?: { block: bigint; usd: number } }) {
  if (o.eth !== undefined) f.on(CHAINLINK_ETH_USD, FEED_SIG, [], FEED_TYPES, feedAnswer(o.eth));
  if (o.btc !== undefined) f.on(CHAINLINK_BTC_USD, FEED_SIG, [], FEED_TYPES, feedAnswer(o.btc));
  if (o.ethThen) f.onAt(o.ethThen.block, CHAINLINK_ETH_USD, FEED_SIG, [], FEED_TYPES, feedAnswer(o.ethThen.usd));
  if (o.btcThen) f.onAt(o.btcThen.block, CHAINLINK_BTC_USD, FEED_SIG, [], FEED_TYPES, feedAnswer(o.btcThen.usd));
}

const SLOT0 = ["uint160", "int24", "uint16", "uint16", "uint16", "uint8", "bool"];

/**
 * A Uniswap v3 pool of `token` against `quote` (WETH or USDC) holding `quoteBalance` of the quote token. `ratio` is token1-per-token0 in RAW units;
 * `token0` says which side is which. `then` gives the same pool's ratio at a past block.
 */
export function setV3Pool(f: FakeBase, o: { token: Address; quote: Address; fee: number; pool: Address; token0: Address; ratio: number; quoteBalance: bigint; then?: { block: bigint; ratio: number } }) {
  f.on(BASE.uniswapV3Factory, "getPool(address,address,uint24)", [o.token, o.quote, o.fee], ["address"], [o.pool]);
  f.on(o.quote, "balanceOf(address)", [o.pool], ["uint256"], [o.quoteBalance]);
  f.on(o.pool, "token0()", [], ["address"], [o.token0]);
  f.on(o.pool, "slot0()", [], SLOT0, [sqrtPriceX96(o.ratio), 0, 0, 0, 0, 0, true]);
  if (o.then) {
    f.onAt(o.then.block, o.pool, "token0()", [], ["address"], [o.token0]);
    f.onAt(o.then.block, o.pool, "slot0()", [], SLOT0, [sqrtPriceX96(o.then.ratio), 0, 0, 0, 0, 0, true]);
  }
}
