import { decodeFunctionResult, encodeFunctionData, erc20Abi, hexToNumber } from "viem";

/**
 * Arc Mainnet (chain 5042) reads. The OwnFlow sandbox can only read Base through ctx.rpc, so Arc is read with plain JSON-RPC over ctx.fetch,
 * sent to the public Arc RPC listed in the AchSwap docs (https://docs.achswap.app/getting-started/network-setup).
 */
export const ARC_RPC = "https://rpc.mainnet.arc.io";

type Fetch = (url: string, init?: Record<string, unknown>) => Promise<{ status: number; text: string }>;
type RpcReply = { id: number; result?: string; error?: { message: string } };

/** One batched JSON-RPC POST (one web request): the block number, plus symbol() and decimals() of `token` when given. */
export async function readArc(fetch: Fetch, token?: string): Promise<{ block: number; symbol?: string; decimals?: number }> {
  const calls: unknown[] = [{ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }];
  if (token) {
    for (const [id, functionName] of [[2, "symbol"], [3, "decimals"]] as const) {
      calls.push({ jsonrpc: "2.0", id, method: "eth_call", params: [{ to: token, data: encodeFunctionData({ abi: erc20Abi, functionName }) }, "latest"] });
    }
  }
  const res = await fetch(ARC_RPC, { method: "POST", json: calls, accept: "json" });
  if (res.status !== 200) throw new Error(`Arc RPC answered ${res.status}`);
  const replies = JSON.parse(res.text) as RpcReply[];
  const byId = new Map(replies.map((r) => [r.id, r]));
  const block = byId.get(1)?.result;
  if (!block) throw new Error("Arc RPC gave no block number");
  const out: { block: number; symbol?: string; decimals?: number } = { block: hexToNumber(block as `0x${string}`) };
  const sym = byId.get(2)?.result;
  const dec = byId.get(3)?.result;
  if (sym && sym !== "0x") out.symbol = decodeFunctionResult({ abi: erc20Abi, functionName: "symbol", data: sym as `0x${string}` });
  if (dec && dec !== "0x") out.decimals = decodeFunctionResult({ abi: erc20Abi, functionName: "decimals", data: dec as `0x${string}` });
  return out;
}
