// pnpm agent:bundle <id>   a SUBMITTED agent's sandbox build: agents/<id>/sandbox/{agent.bundle.js, manifest.json, bundle.json}.
// Runs the agent's code (to make its manifest), so it belongs INSIDE the review container: `pnpm agent:review <id>` calls it there. Do not run it on a PC.
import { join } from "node:path";
import { AGENTS_ROOT } from "../lib/agents/core.mjs";
import { bundleAgent } from "../lib/agents/bundle.mjs";
import { readSubmission } from "../lib/agents/submission.mjs";

const id = process.argv.slice(2).find((a) => !a.startsWith("--"));
const dir = id ? join(AGENTS_ROOT, id) : "";
if (!id || !/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(id) || !readSubmission(dir)?.value) {
  console.error("usage: pnpm agent:bundle <id of a submitted agent: agents/<id>/submission.json>");
  process.exit(2);
}
const problems = await bundleAgent({ id, dir });
if (problems.length > 0) {
  console.error(`FAIL ${id}`);
  for (const p of problems) console.error(`       - ${p}`);
  process.exit(1);
}
console.log(`ok   ${id}: agents/${id}/sandbox/ written`);
