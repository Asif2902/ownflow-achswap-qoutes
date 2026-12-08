// pnpm agent:run <id> '<input json>' [--command <name>] [--settings '<json>'] [--live] [--mock-llm]
// Runs an agent through the SAME pipeline as the platform (settings, input, check, deadline, output schema, wording rule, stamps).
// Default: against the recorded fixtures of agents/<id>/test/fixtures (no network). --live: against the real Base RPC in .env (TOKEN_SAFETY_RPC_URL).
import { join } from "node:path";
import { createSecretGuard, executeAgent } from "@ownflow/agent-sdk";
import { fixtureBackend, loadFixtureDir, testSecrets } from "@ownflow/agent-sdk/testing";
import { AGENTS_ROOT, agentFolders, loadDefinition } from "../lib/agents/core.mjs";
import { liveBackend, providersFor, secretsFromEnv } from "../lib/agents/live.mjs";
import { ensureAgentDeps } from "../lib/agents/deps.mjs";
import { readSubmission } from "../lib/agents/submission.mjs";

const args = process.argv.slice(2);
const positional = args.filter((a, i) => !a.startsWith("--") && !["--settings", "--command"].includes(args[i - 1]));
const command = args.includes("--command") ? args[args.indexOf("--command") + 1] : undefined;
const [id, inputText] = positional;
const settingsText = args.includes("--settings") ? args[args.indexOf("--settings") + 1] : undefined;
const live = args.includes("--live");
if (!id) {
  console.error("usage: pnpm agent:run <id> '<input json>' [--command <name>] [--settings '<json>'] [--live] [--mock-llm]");
  process.exit(2);
}
const folder = agentFolders().find((f) => f.id === id);
if (!folder) {
  console.error(`no agent "${id}" in agents/ (found: ${agentFolders().map((f) => f.id).join(", ") || "none"})`);
  process.exit(1);
}
let input, settings;
try {
  input = inputText ? JSON.parse(inputText) : {};
  settings = settingsText ? JSON.parse(settingsText) : undefined;
} catch (e) {
  console.error(`the input or settings are not valid JSON: ${e.message}`);
  process.exit(2);
}

// the agent's own libraries, installed from its lockfile on a fresh clone (never for somebody else's submitted agent: that happens in the review container)
if (!readSubmission(folder.dir)) {
  const libProblems = ensureAgentDeps(folder.dir);
  if (libProblems.length) {
    console.error(libProblems.join("; "));
    process.exit(1);
  }
}
const def = await loadDefinition(join(folder.dir, "agent.ts"));
// secrets: live, the values in this computer's .env (AGENT_SECRET_<NAME>); from fixtures, stand-ins (a test never needs a real key)
const fromEnv = live ? secretsFromEnv(def) : { values: testSecrets(def), missing: [] };
if (fromEnv.missing.length) console.error(`this agent needs ${fromEnv.missing.join(", ")} in .env to run live`);
const secrets = fromEnv.values;
const backend = live ? liveBackend({ mockLlm: args.includes("--mock-llm"), providers: providersFor(def, readSubmission(folder.dir)) }) : fixtureBackend(loadFixtureDir(join(folder.dir, "test", "fixtures")), createSecretGuard(secrets, def.secrets ?? []));
const outcome = await executeAgent(def, input, { command, settings, backend, secrets });
const replayMisses = !live && backend.misses?.length ? backend.misses : [];

if (!outcome.ok) {
  console.error(`FAILED (${outcome.kind}): ${outcome.reason}${outcome.publicReason ? `\n  shown to the owner: ${outcome.publicReason}` : ""}`);
  if (replayMisses.length) console.error(`  no fixture for: ${replayMisses[0].slice(0, 200)}\n  record one with: pnpm agent:record ${id} '${JSON.stringify(input)}'${command ? ` --command ${command}` : ""}`);
  console.error(`  usage: ${JSON.stringify(outcome.usage)}`);
  process.exit(1);
}
console.log(JSON.stringify(outcome.output, null, 2));
console.error(`\nok in ${outcome.usage.latencyMs} ms  (rpc ${outcome.usage.rpc}, fetch ${outcome.usage.fetch}, model ${outcome.usage.llm}${outcome.usage.model ? ` ${outcome.usage.model}` : ""})  ${live ? "LIVE" : "from fixtures"}`);
