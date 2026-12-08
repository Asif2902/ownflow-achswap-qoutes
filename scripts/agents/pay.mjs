// pnpm agent:pay "<url>" [--max 0.10]
// Pays one x402 call with Base Sepolia TEST USDC and prints the answer: GET the url, read the 402, sign ONE EIP-3009 authorization for exactly the asked
// amount, GET again. The key is AGENT_PAYER_PRIVATE_KEY in .env: a THROWAWAY key that holds only test USDC (faucet.circle.com, Base Sepolia). No ETH is
// needed: the facilitator pays the gas. It never signs on another network, for another asset, or for more than --max (default 0.10 USDC).
import { privateKeyToAccount } from "viem/accounts";
import { cliEnv } from "../lib/agents/live.mjs";
import { EXPLORER_TX, payFor, PUBLIC_RPC, rawToUsdc, usdcBalance, usdcToRaw } from "../lib/agents/x402-dev.mjs";

const USAGE = 'usage: pnpm agent:pay "<url with its query string>" [--max 0.10]';
const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const url = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--max");
const stop = (msg, code = 1) => {
  console.error(msg);
  process.exit(code);
};
if (!url || !/^https?:\/\//.test(url)) stop(USAGE, 2);

let maxRaw;
try {
  maxRaw = usdcToRaw(opt("--max") ?? "0.10");
} catch (e) {
  stop(e.message, 2);
}
const env = cliEnv();
const key = (env.AGENT_PAYER_PRIVATE_KEY ?? "").trim();
if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
  stop(
    "set AGENT_PAYER_PRIVATE_KEY in .env: a NEW throwaway key that only ever holds Base Sepolia test USDC.\n" +
      "  make one: node -e \"console.log(require('viem/accounts').generatePrivateKey())\"\n" +
      "  fund it:  https://faucet.circle.com (Base Sepolia, USDC). No ETH is needed.",
  );
}
const account = privateKeyToAccount(key);

try {
  const balance = await usdcBalance(account.address, env.BASE_SEPOLIA_RPC_URL || PUBLIC_RPC);
  console.error(`payer ${account.address}: ${rawToUsdc(balance)} test USDC`);
  if (balance === 0n) stop("  it holds no test USDC: get some at https://faucet.circle.com (Base Sepolia)");
} catch {
  console.error(`payer ${account.address} (balance not read)`);
}

const r = await payFor({ url, account, maxRaw });
if (r.problem) {
  console.error(r.problem);
  if (r.body !== undefined) console.log(typeof r.body === "string" ? r.body : JSON.stringify(r.body, null, 2));
  process.exit(1);
}
console.log(typeof r.body === "string" ? r.body : JSON.stringify(r.body, null, 2));
const s = r.paid?.settle;
if (r.status === 200 && s?.success) {
  console.error(`\npaid ${rawToUsdc(r.paid.requirement.maxAmountRequired)} USDC to ${r.paid.requirement.payTo}\ntx ${EXPLORER_TX}${s.transaction}`);
} else {
  console.error(`\nstatus ${r.status}: ${r.status === 502 ? "the agent failed, the payment was NOT settled (nothing was charged)" : "not paid"}`);
  process.exit(1);
}
