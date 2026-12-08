// pnpm agents:build            validate every agent and generate the manifests and the registry (agents/_generated)
// pnpm agent:validate [id]     the same checks, writes nothing
//   --only <id> | <id>         one agent       --check   write nothing       --require-released   CI / Docker: every agent's version must be released
//   A submitted agent (submission.json) is never loaded here: its reviewed sandbox/ bundle and manifest are checked and registered instead.
import { buildAgents } from "../lib/agents/core.mjs";

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const valueAfter = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const only = valueAfter("--only") ?? args.find((a) => !a.startsWith("--"));
const check = flag("--check");

// --load-submitted: ONLY inside the review container (pnpm agent:review): load a submitted agent's code to check it in full
const { results, entries, failed } = await buildAgents({ only, check, requireReleased: flag("--require-released"), loadSubmitted: flag("--load-submitted") });
for (const r of results) {
  console.log(`${r.problems.length === 0 ? "ok  " : "FAIL"} ${r.id}`);
  for (const p of r.problems) console.log(`       - ${p}`);
  for (const w of r.warnings) console.log(`       warning: ${w}`);
}
if (results.length === 0) console.log("no agents found in agents/");
if (failed) {
  console.error(`\nagents: ${results.filter((r) => r.problems.length > 0).length} of ${results.length} failed`);
  process.exit(1);
}
console.log(check ? `\nagents: ${results.length} valid` : `\nagents: ${results.length} valid, ${entries.length} registered (agents/_generated written)`);
