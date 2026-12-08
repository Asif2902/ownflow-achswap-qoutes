import { decodeAbiParameters, encodeFunctionData, parseAbi, type Abi, type Address, type Hex, type PublicClient } from "viem";

/**
 * The read-only Base mainnet access the data agents share. An agent gets a viem client from `ctx.rpc(8453)` (a transport that carries read methods only);
 * `readerFromClient` wraps it in the small interface the agents' modules were written against, and every method answers `undefined` instead of throwing when
 * the node cannot answer, so an agent reports "unavailable" for that one number and never guesses it.
 */
export const BASE_CHAIN_ID = 8453;
/** Base makes a block every 2 seconds. */
export const BLOCKS_PER_DAY = 43_200n;

export interface Reader {
  getCode(address: Address): Promise<Hex | undefined>;
  getStorageAt(address: Address, slot: Hex): Promise<Hex | undefined>;
  /** eth_call. Returns undefined when the call reverts or fails. */
  call(to: Address, data: Hex, opts?: { stateOverride?: Record<string, unknown> }): Promise<Hex | undefined>;
}

export interface RawLog {
  topics: Hex[];
  data: Hex;
  blockNumber: bigint;
}

export interface BaseReader extends Reader {
  /** eth_getLogs for one contract and topic filter over [fromBlock, toBlock]; undefined when the node refuses (range too wide, too many results, down). */
  getLogs(p: { address: Address; topics: (Hex | null)[]; fromBlock: bigint; toBlock: bigint }): Promise<RawLog[] | undefined>;
  getBalance(address: Address): Promise<bigint | undefined>;
  blockNumber(): Promise<bigint | undefined>;
  /** eth_call at a past block. undefined when it fails (a public node keeps little old state). */
  callAt(to: Address, data: Hex, block: bigint): Promise<Hex | undefined>;
}

const safe = async <T>(f: () => Promise<T>): Promise<T | undefined> => {
  try {
    return await f();
  } catch {
    return undefined;
  }
};

export function readerFromClient(client: PublicClient): BaseReader {
  return {
    getCode: async (address) => (await client.getCode({ address })) ?? "0x",
    getStorageAt: (address, slot) => client.getStorageAt({ address, slot }),
    call: (to, data, opts) => safe(async () => (await client.call({ to, data, ...(opts?.stateOverride ? { stateOverride: opts.stateOverride as never } : {}) })).data),
    getBalance: (address) => safe(() => client.getBalance({ address })),
    blockNumber: () => safe(() => client.getBlockNumber()),
    callAt: (to, data, block) => safe(async () => (await client.call({ to, data, blockNumber: block })).data),
    getLogs: (p) =>
      safe(async () => {
        const rows = (await client.request({
          method: "eth_getLogs",
          params: [{ address: p.address, topics: p.topics, fromBlock: `0x${p.fromBlock.toString(16)}`, toBlock: `0x${p.toBlock.toString(16)}` }],
        } as never)) as { topics: Hex[]; data: Hex; blockNumber: Hex }[];
        return rows.map((r) => ({ topics: r.topics, data: r.data, blockNumber: BigInt(r.blockNumber) }));
      }),
  };
}

/** Calls a view function and decodes one value; undefined on revert, empty answer or garbage. */
export async function readOne<T>(reader: Reader, to: Address, abi: Abi, fn: string, args: unknown[], type: string): Promise<T | undefined> {
  try {
    const data = encodeFunctionData({ abi, functionName: fn, args } as never);
    const out = await reader.call(to, data);
    if (!out || out === "0x") return undefined;
    // some old tokens return bytes32 for name/symbol: a 32-byte answer for a "string" is read as text
    if (type === "string" && out.length === 66) {
      const bytes = Uint8Array.from((out.slice(2).match(/../g) ?? []).map((h) => parseInt(h, 16)));
      const text = new TextDecoder().decode(bytes).replace(/\0+$/g, "");
      return (/^[\x20-\x7e]+$/.test(text) ? text : undefined) as T | undefined;
    }
    const [v] = decodeAbiParameters([{ type }], out as Hex);
    return v as T;
  } catch {
    return undefined;
  }
}

/** Reads one view function (at `block` when given) and decodes the value(s); undefined on revert, an empty answer or garbage. */
export async function readAt<T>(reader: BaseReader, to: Address, abi: Abi, fn: string, args: unknown[], types: string[], block?: bigint): Promise<T | undefined> {
  try {
    const data = encodeFunctionData({ abi, functionName: fn, args } as never);
    const out = block === undefined ? await reader.call(to, data) : await reader.callAt(to, data, block);
    if (!out || out === "0x") return undefined;
    const values = decodeAbiParameters(types.map((type) => ({ type })), out);
    return (types.length === 1 ? values[0] : values) as T;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Multicall3: many reads in one request (a wallet has dozens of balances)

export const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
const multicallAbi = parseAbi(["function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)"]);
const CHUNK = 60;

/** Runs the calls through Multicall3 (60 at a time); a call that reverts answers undefined. If Multicall3 itself fails the calls are made one by one. */
export async function multicall(reader: BaseReader, calls: { to: Address; data: Hex }[]): Promise<(Hex | undefined)[]> {
  const out: (Hex | undefined)[] = [];
  for (let i = 0; i < calls.length; i += CHUNK) {
    const part = calls.slice(i, i + CHUNK);
    let results: (Hex | undefined)[] | undefined;
    try {
      const data = encodeFunctionData({ abi: multicallAbi, functionName: "aggregate3", args: [part.map((c) => ({ target: c.to, allowFailure: true, callData: c.data }))] });
      const raw = await reader.call(MULTICALL3, data);
      if (raw && raw !== "0x") {
        const [decoded] = decodeAbiParameters([{ type: "tuple[]", components: [{ name: "success", type: "bool" }, { name: "returnData", type: "bytes" }] }], raw);
        const rows = decoded as readonly { success: boolean; returnData: Hex }[];
        if (rows.length === part.length) results = rows.map((r) => (r.success && r.returnData !== "0x" ? r.returnData : undefined));
      }
    } catch {
      results = undefined;
    }
    out.push(...(results ?? (await Promise.all(part.map((c) => reader.call(c.to, c.data))))));
  }
  return out;
}
