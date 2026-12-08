// pnpm agent:serve <id> (--pay-to 0x… | --vault 0x…) [--price 0.01] [--port 4021] [--sandbox] [--mock-llm] [--settings '<json>'] [--facilitator <url>]
// Your agent as a PAID x402 endpoint on this computer, paid with Base Sepolia TEST USDC: http://127.0.0.1:<port>/a/<id>?<input>
// Then pay it with `pnpm agent:pay <that url>` (or any x402 client on Base Sepolia). The payment goes to --pay-to (your own address), or to an OwnFlow vault
// on Base Sepolia with --vault (then its split can be seen in the app). The agent runs in Node like `agent:run --live`; --sandbox runs its sandbox bundle
// in Deno with the platform's flags (Deno must be installed, or DENO_PATH set).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeAgent } from "@ownflow/agent-sdk";
import { getAddress, isAddress, toFunctionSelector } from "viem";
import { BUNDLE_FILE, agentFolders, loadDefinition } from "../lib/agents/core.mjs";
import { bundleAgent } from "../lib/agents/bundle.mjs";
import { denoRunner, findDeno } from "../lib/agents/deno-run.mjs";
import { ensureAgentDeps } from "../lib/agents/deps.mjs";
import { createDevServer } from "../lib/agents/dev-server.mjs";
import { cliEnv, liveBackend, providersFor, secretsFromEnv } from "../lib/agents/live.mjs";
import { readSubmission } from "../lib/agents/submission.mjs";
import { facilitatorClient, PUBLIC_FACILITATOR, PUBLIC_RPC, rawToUsdc, usdcToRaw } from "../lib/agents/x402-dev.mjs";

const USAGE = "usage: pnpm agent:serve <id> (--pay-to 0x… | --vault 0x…) [--price 0.01] [--port 4021] [--sandbox] [--mock-llm] [--settings '<json>'] [--facilitator <url>]";
const args = process.argv.slice(2);
const VALUED = ["--pay-to", "--vault", "--price", "--port", "--settings", "--facilitator"];
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const id = args.find((a, i) => !a.startsWith("--") && !VALUED.includes(args[i - 1]));
const stop = (msg, code = 1) => {
  console.error(msg);
  process.exit(code);
};
if (!id) stop(USAGE, 2);

const payToText = opt("--pay-to");
const vaultText = opt("--vault");
if (!payToText === !vaultText) stop(`give exactly one of --pay-to (your address) or --vault (an OwnFlow vault on Base Sepolia)\n${USAGE}`, 2);
const target = payToText ?? vaultText;
if (!isAddress(target ?? "")) stop(`"${target}" is not an address`, 2);
const payTo = getAddress(target);
let priceRaw, settings;
try {
  priceRaw = opt("--price") ? usdcToRaw(opt("--price")) : undefined;
  settings = opt("--settings") ? JSON.parse(opt("--settings")) : undefined;
} catch (e) {
  stop(e.message, 2);
}
const port = Number(opt("--port") ?? 4021);
if (!Number.isInteger(port) || port < 1 || port > 65535) stop("--port must be a port number", 2);

const folder = agentFolders().find((f) => f.id === id);
if (!folder) stop(`no agent "${id}" in agents/`);
if (readSubmission(folder.dir)) stop("this is a submitted agent: agent:serve is for your own agents (a submission runs only in the review container and the sandbox)");
const libProblems = ensureAgentDeps(folder.dir);
if (libProblems.length) stop(libProblems.join("; "));

const env = cliEnv();
const sepoliaRpc = env.BASE_SEPOLIA_RPC_URL || PUBLIC_RPC;
if (vaultText) await checkVault(payTo);

const def = await loadDefinition(join(folder.dir, "agent.ts"));
const fromEnv = secretsFromEnv(def, env);
if (fromEnv.missing.length) stop(`this agent needs ${fromEnv.missing.join(", ")} in .env`);
const backend = liveBackend({ mockLlm: args.includes("--mock-llm"), providers: providersFor(def, null), env });

let run = (job) => executeAgent(def, job.input, { command: job.command, settings: job.settings, backend, secrets: job.secrets });
let scratch;
if (args.includes("--sandbox")) {
  const deno = findDeno(env);
  if (!deno) stop("Deno is not installed (or set DENO_PATH): https://deno.com. Without --sandbox the agent runs in Node.");
  scratch = mkdtempSync(join(tmpdir(), `ownflow-serve-${id}-`));
  const problems = await bundleAgent({ id, dir: folder.dir, out: scratch });
  if (problems.length) stop(`the sandbox bundle could not be built:\n  - ${problems.join("\n  - ")}`);
  run = denoRunner({ denoPath: deno, bundleFile: join(scratch, BUNDLE_FILE), backend, timeoutMs: def.timeoutMs }).run;
}

const facilitatorUrl = opt("--facilitator") ?? env.AGENT_FACILITATOR_URL ?? PUBLIC_FACILITATOR;
const server = createDevServer({ id, def, run, payTo, priceRaw, facilitator: facilitatorClient(facilitatorUrl), settings, secrets: fromEnv.values });
server.on("error", (e) => stop(e.code === "EADDRINUSE" ? `port ${port} is already in use (another agent:serve?): choose another with --port` : `the server could not start: ${e.message}`));
server.listen(port, "127.0.0.1", () => {
  const base = `http://127.0.0.1:${port}/a/${id}`;
  const cmds = def.defaultCommand ? [] : Object.keys(def.commands);
  const price = priceRaw ? rawToUsdc(priceRaw) : Object.values(def.commands).map((c) => `${c.name} ${rawToUsdc(c.defaultPriceRaw)}`).join(", ");
  console.error(
    [
      `${def.name} is listening (Base Sepolia, TEST USDC only)`,
      `  url:         ${base}${cmds.length ? `/<${cmds.join("|")}>` : ""}?<input as query string>`,
      `  price:       ${price} USDC`,
      `  paid to:     ${payTo}${vaultText ? " (OwnFlow vault)" : ""}`,
      `  runs in:     ${scratch ? "Deno sandbox (the platform's flags)" : "Node"}`,
      `  facilitator: ${facilitatorUrl}`,
      `pay it:  pnpm agent:pay "${base}${cmds.length ? `/${cmds[0]}` : ""}?..."`,
      "Ctrl+C stops it.",
    ].join("\n"),
  );
});
const close = () => {
  server.close();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  process.exit(0);
};
process.on("SIGINT", close);
process.on("SIGTERM", close);

/** --vault must be a contract that answers like a vault (owner()) on Base Sepolia: a typo would send the test money nowhere useful. */
async function checkVault(address) {
  const call = async (method, params) => {
    const res = await fetch(sepoliaRpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(15_000) });
    const body = await res.json();
    if (body.error) throw new Error(body.error.message);
    return body.result;
  };
  try {
    const code = await call("eth_getCode", [address, "latest"]);
    if (!code || code === "0x") stop(`${address} has no contract on Base Sepolia: is it your vault's address?`);
    const read = (fn) => call("eth_call", [{ to: address, data: toFunctionSelector(`${fn}()`) }, "latest"]).catch(() => null);
    const [owner, opexWallet] = [await read("owner"), await read("opexWallet")];
    if (owner?.length !== 66 || opexWallet?.length !== 66) stop(`${address} does not answer owner() and opexWallet(): it is not an OwnFlow vault`);
    console.error(`vault ${address}, owner 0x${owner.slice(26)}`);
  } catch (e) {
    stop(`could not read the vault on Base Sepolia: ${e.message}`);
  }
}
