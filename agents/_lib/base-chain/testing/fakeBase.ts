import { decodeAbiParameters, encodeAbiParameters, encodeFunctionData, parseAbi, type Address, type Hex } from "viem";
import type { BaseReader, RawLog } from "../reader.js";
import { MULTICALL3 } from "../reader.js";

/**
 * A scripted Base mainnet for the template tests: no network. An answer is set per call (`on`), per call at a past block (`onAt`), a balance and a block number.
 * Anything not set reverts (undefined), like a call to a contract that does not have the function. Multicall3 is answered from the same script, call by call.
 */
export class FakeBase implements BaseReader {
  answers = new Map<string, Hex>();
  past = new Map<string, Hex>();
  balances = new Map<string, bigint>();
  block: bigint | undefined = 30_000_000n;
  failAll = false;
  /** Number of eth_calls that reached the node (a multicall counts once, its parts not). */
  calls = 0;
  /** Set false to answer nothing for past blocks, like a node that keeps no old state. */
  archive = true;

  async getCode(): Promise<Hex> {
    return "0x";
  }
  async getStorageAt(): Promise<Hex> {
    return `0x${"0".repeat(64)}`;
  }
  private answer(to: Address, data: Hex): Hex | undefined {
    if (to.toLowerCase() === MULTICALL3.toLowerCase()) {
      const [calls] = decodeAbiParameters([{ type: "tuple[]", components: [{ name: "target", type: "address" }, { name: "allowFailure", type: "bool" }, { name: "callData", type: "bytes" }] }], `0x${data.slice(10)}` as Hex);
      const rows = (calls as readonly { target: Address; callData: Hex }[]).map((c) => {
        const r = this.answers.get(key(c.target, c.callData));
        return { success: r !== undefined, returnData: (r ?? "0x") as Hex };
      });
      return encodeAbiParameters([{ type: "tuple[]", components: [{ name: "success", type: "bool" }, { name: "returnData", type: "bytes" }] }], [rows]);
    }
    return this.answers.get(key(to, data));
  }
  async call(to: Address, data: Hex): Promise<Hex | undefined> {
    this.calls++;
    if (this.failAll) return undefined;
    return this.answer(to, data);
  }
  async callAt(to: Address, data: Hex, block: bigint): Promise<Hex | undefined> {
    this.calls++;
    if (this.failAll || !this.archive) return undefined;
    return this.past.get(`${key(to, data)}@${block}`);
  }
  /** Logs by contract; a window that has more than `maxLogsPerCall` rows, or is wider than `maxRange` blocks, is refused like a real node does. */
  logs = new Map<string, RawLog[]>();
  maxRange = Number.MAX_SAFE_INTEGER;
  maxLogsPerCall = Infinity;
  logCalls: { fromBlock: bigint; toBlock: bigint }[] = [];
  async getLogs(p: { address: Address; topics: (Hex | null)[]; fromBlock: bigint; toBlock: bigint }): Promise<RawLog[] | undefined> {
    this.logCalls.push({ fromBlock: p.fromBlock, toBlock: p.toBlock });
    if (this.failAll || p.toBlock - p.fromBlock + 1n > BigInt(this.maxRange)) return undefined;
    const rows = (this.logs.get(p.address.toLowerCase()) ?? []).filter(
      (l) => l.blockNumber >= p.fromBlock && l.blockNumber <= p.toBlock && p.topics.every((t, i) => t === null || l.topics[i]?.toLowerCase() === t.toLowerCase()),
    );
    return rows.length > this.maxLogsPerCall ? undefined : rows;
  }
  async getBalance(address: Address): Promise<bigint | undefined> {
    return this.failAll ? undefined : (this.balances.get(address.toLowerCase()) ?? 0n);
  }
  async blockNumber(): Promise<bigint | undefined> {
    return this.failAll ? undefined : this.block;
  }

  private encode(sig: string, args: unknown[], types: string[], values: unknown[]) {
    const abi = parseAbi([`function ${sig}`] as never);
    const name = sig.slice(0, sig.indexOf("("));
    return { data: encodeFunctionData({ abi, functionName: name, args } as never), out: encodeAbiParameters(types.map((type) => ({ type })), values as never) };
  }
  /** The answer of `sig(args)` on `to`, now. */
  on(to: Address, sig: string, args: unknown[], types: string[], values: unknown[]) {
    const { data, out } = this.encode(sig, args, types, values);
    this.answers.set(key(to, data), out);
    return this;
  }
  /** The answer of `sig(args)` on `to` as it was at `block`. */
  onAt(block: bigint, to: Address, sig: string, args: unknown[], types: string[], values: unknown[]) {
    const { data, out } = this.encode(sig, args, types, values);
    this.past.set(`${key(to, data)}@${block}`, out);
    return this;
  }
}

const key = (to: Address, data: Hex) => `${to.toLowerCase()}:${data.toLowerCase()}`;

/** latestRoundData() of a Chainlink feed with `usd` dollars (8 decimals). */
export const feedAnswer = (usd: number): [bigint, bigint, bigint, bigint, bigint] => [1n, BigInt(Math.round(usd * 1e8)), 0n, 0n, 1n];
export const FEED_SIG = "latestRoundData()";
export const FEED_TYPES = ["uint80", "int256", "uint256", "uint256", "uint80"];

/** sqrtPriceX96 for a pool whose token1-per-token0 ratio (in raw units) is `ratio`. */
export const sqrtPriceX96 = (ratio: number): bigint => BigInt(Math.floor(Math.sqrt(ratio) * 2 ** 48)) * 2n ** 48n;
