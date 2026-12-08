// pnpm agent:record <id> '<input json>' [--command <name>] [--settings '<json>'] [--name recorded] [--mock-llm]
// Runs the agent LIVE once and writes every chain read, page fetch and model answer it made to agents/<id>/test/fixtures/<name>.json, so its tests replay
// REAL data without a network. Review the file before committing it (it is what the tests will believe).
import { join } from "node:path";
import { createSecretGuard, executeAgent } from "@ownflow/agent-sdk";
import { recordingBackend, saveFixtureFile } from "@ownflow/agent-sdk/testing";
import { agentFolders, loadDefinition } from "../lib/agents/core.mjs";
import { liveBackend, providersFor, secretsFromEnv } from "../lib/agents/live.mjs";
import { ensureAgentDeps } from "../lib/agents/deps.mjs";
import { readSubmission } from "../lib/agents/submission.mjs";

const args = process.argv.slice(2);
const valueOf = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const positional = args.filter((a, i) => !a.startsWith("--") && !["--settings", "--name", "--command"].includes(args[i - 1]));
const [id, inputText] = positional;
if (!id) {
  console.error("usage: pnpm agent:record <id> '<input json>' [--command <name>] [--settings '<json>'] [--name recorded] [--mock-llm]");
  process.exit(2);
}
const folder = agentFolders().find((f) => f.id === id);
if (!folder) {
  console.error(`no agent "${id}" in agents/`);
  process.exit(1);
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
// the real keys come from this computer's .env (AGENT_SECRET_<NAME>); what is written to disk holds [secret:name] in their place, never a value
const { values: secrets, missing } = secretsFromEnv(def);
if (missing.length) {
  console.error(`this agent needs ${missing.join(", ")} in .env to record`);
  process.exit(1);
}
const rec = recordingBackend(liveBackend({ mockLlm: args.includes("--mock-llm"), providers: providersFor(def, readSubmission(folder.dir)) }), createSecretGuard(secrets, def.secrets ?? []));
const outcome = await executeAgent(def, inputText ? JSON.parse(inputText) : {}, { command: valueOf("--command"), settings: valueOf("--settings") ? JSON.parse(valueOf("--settings")) : undefined, backend: rec, secrets });
const file = join(folder.dir, "test", "fixtures", `${valueOf("--name") ?? "recorded"}.json`);
const count = Object.keys(rec.entries).length;
if (count === 0) {
  console.error("the agent made no outside call, so there is nothing to record");
  process.exit(outcome.ok ? 0 : 1);
}
saveFixtureFile(file, rec.entries, `recorded from a live run of ${id} on ${new Date().toISOString().slice(0, 10)}`);
console.log(`wrote ${count} fixture${count === 1 ? "" : "s"} to ${file}`);
console.log(outcome.ok ? "the run succeeded" : `the run FAILED (${outcome.kind}): ${outcome.reason}  (its errors are recorded too)`);
process.exit(outcome.ok ? 0 : 1);
