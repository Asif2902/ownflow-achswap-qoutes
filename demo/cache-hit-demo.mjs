// Live demo of ctx.store: runs achswap-quote twice against the REAL services with ONE store (what the platform keeps between calls).
// The 1st call asks AchSwap (storage.quote = "miss"); the 2nd, a few seconds later, is served from the store ("hit", no /quote request).
// Run from the repository root:  node --import tsx demo/cache-hit-demo.mjs
// Prints only figures and storage state, never a key.
import { executeAgent } from "../packages/agent-sdk/dist/index.js";
import { liveBackend, secretsFromEnv } from "../scripts/lib/agents/live.mjs";
import { loadDefinition } from "../scripts/lib/agents/core.mjs";

const def = await loadDefinition(new URL("../agents/achswap-quote/agent.ts", import.meta.url).pathname);
const { values: secrets, missing } = secretsFromEnv(def);
if (missing.length) throw new Error(`set ${missing.join(", ")} in agent-sdk/.env`);
const backend = liveBackend({ mockLlm: true }); // one backend = one store, shared by both calls
const input = { tokenIn: "0x3600000000000000000000000000000000000000", tokenOut: "0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1", amount: "100" };

for (const call of [1, 2]) {
  if (call === 2) await new Promise((r) => setTimeout(r, 3000));
  const ops = [];
  const watched = { ...backend, call: (op, signal) => (ops.push(op.op === "fetch" ? `fetch ${new URL(op.url).host}${new URL(op.url).pathname}` : op.op), backend.call(op, signal)) };
  const r = await executeAgent(def, input, { command: "quote", backend: watched, secrets });
  if (!r.ok) {
    console.log(`call ${call}: FAILED ${r.reason}`);
    continue;
  }
  const o = r.output;
  console.log(`call ${call}: ${o.amountIn} ${o.tokenIn.symbol} -> ${o.amountOut} ${o.tokenOut.symbol} | storage ${JSON.stringify(o.storage)} | signed by ${o.attestation?.signer ?? "none"}`);
  console.log(`         outside calls: ${ops.filter((x) => !x.startsWith("store.") && !x.startsWith("cache.") && x !== "log").join(", ") || "none"}`);
}
