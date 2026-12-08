import type { Backend, FetchResult, Json, Op } from "@ownflow/agent-sdk";
import type { Address, Hex } from "viem";
import type { BaseReader, Reader } from "../reader.js";

/**
 * For tests: a `Backend` that answers an agent's chain reads from a scripted chain (a `FakeBase`, or any `Reader`). The agent calls `ctx.rpc(8453)`, viem sends
 * JSON-RPC, and this maps each read method to the scripted chain, so the whole path (viem -> ctx -> backend) is exercised without a network.
 * A call the script does not answer is a revert (JSON-RPC error 3), like a contract without that function.
 */
export interface ReaderBackendOptions {
  /** Answers `ctx.fetch(url)`; absent: any fetch fails. */
  fetch?: (url: string) => Promise<Partial<FetchResult> & { text: string }> | (Partial<FetchResult> & { text: string });
  /** Counts what the agent asked, by method. */
  calls?: Record<string, number>;
}

const revert = () => Object.assign(new Error("execution reverted"), { code: 3 });
const hex = (n: bigint) => `0x${n.toString(16)}`;

export function readerBackend(reader: Reader & Partial<BaseReader>, opts: ReaderBackendOptions = {}): Backend {
  const cache = new Map<string, Json>();
  return {
    async call(op: Op) {
      switch (op.op) {
        case "rpc.request": {
          opts.calls && (opts.calls[op.method] = (opts.calls[op.method] ?? 0) + 1);
          const p = op.params as unknown[];
          switch (op.method) {
            case "eth_chainId":
              return "0x2105";
            case "eth_call": {
              const tx = p[0] as { to: Address; data: Hex };
              const block = p[1];
              const override = p[2] as Record<string, unknown> | undefined;
              const out = block === "latest" || block === undefined ? await reader.call(tx.to, tx.data, override ? { stateOverride: override } : undefined) : await reader.callAt?.(tx.to, tx.data, BigInt(block as string));
              if (out === undefined) throw revert();
              return out;
            }
            case "eth_getCode":
              return (await reader.getCode(p[0] as Address)) ?? "0x";
            case "eth_getStorageAt":
              return (await reader.getStorageAt(p[0] as Address, p[1] as Hex)) ?? `0x${"0".repeat(64)}`;
            case "eth_getBalance": {
              const b = await reader.getBalance?.(p[0] as Address);
              if (b === undefined) throw new Error("the node could not answer");
              return hex(b);
            }
            case "eth_blockNumber": {
              const b = await reader.blockNumber?.();
              if (b === undefined) throw new Error("the node could not answer");
              return hex(b);
            }
            case "eth_getLogs": {
              const f = p[0] as { address: Address; topics: (Hex | null)[]; fromBlock: string; toBlock: string };
              const rows = await reader.getLogs?.({ address: f.address, topics: f.topics, fromBlock: BigInt(f.fromBlock), toBlock: BigInt(f.toBlock) });
              if (!rows) throw new Error("the node refused the log request");
              return rows.map((r) => ({ ...r, blockNumber: hex(r.blockNumber) })) as unknown as Json;
            }
            default:
              throw new Error(`the scripted chain does not answer ${op.method}`);
          }
        }
        case "fetch": {
          if (!opts.fetch) throw new Error("no fetch is scripted");
          const r = await opts.fetch(op.url);
          return { status: 200, finalUrl: op.url, contentType: "application/json", truncated: false, ...r } as unknown as Json;
        }
        case "cache.get":
          return cache.get(op.key);
        case "cache.set":
          cache.set(op.key, op.value);
          return null;
        case "log":
          return null;
        case "llm.complete":
          throw new Error("no model is scripted");
      }
    },
  };
}
