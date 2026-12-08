import { defineAgent, s, z } from "@ownflow/agent-sdk";

/**
 * ETH Balance Demo: reports the ETH balance of an address on Base, read directly from the chain.
 * Mirrors the example in https://docs.ownflow.xyz/guides/build-your-own-agent
 * Rules to remember: the agent only reaches the outside through `ctx`, only what `permissions` declares, and answers are data only (no advice).
 */
export default defineAgent({
  id: "eth-balance-demo", // must equal the folder name
  name: "ETH Balance Demo",
  description: "Reports the ETH balance of an address on Base, read directly from the chain. Data only.",
  category: "onchain",
  version: "0.1.0",
  defaultPrice: "0.005", // USDC per call (0.001 to 5)
  cacheTtl: { default: 30, min: 0, max: 300 }, // seconds an answer may be reused
  timeoutMs: 15_000,
  dataSources: ["Base mainnet, read directly from the chain"],
  permissions: { rpc: [8453] }, // 8453 = Base mainnet; read-only chain access
  options: z.object({}), // no owner-tunable settings
  input: z.object({
    address: s.address({ label: "Address", help: "A wallet address on Base." }),
  }),
  output: z.object({ address: z.string(), balanceEth: z.number() }),
  display: {
    type: "keyValue",
    items: [
      { label: "Address", path: "address", format: "address" },
      { label: "Balance (ETH)", path: "balanceEth", format: "number" },
    ],
  },
  async run(ctx, input) {
    const wei = await ctx.rpc(8453).getBalance({ address: input.address as `0x${string}` });
    return { address: input.address, balanceEth: Number(wei) / 1e18 };
  },
});
