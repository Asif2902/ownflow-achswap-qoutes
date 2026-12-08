// pnpm agent:check <id>   before submitting: the platform's checks, the automatic review's report and the sandbox build, on this computer.
// Exit 0: ready to submit (the places "to read" still need a person at the platform, which takes longer: fewer is faster).
import { join } from "node:path";
import { AGENTS_ROOT, agentFolders } from "../lib/agents/core.mjs";
import { checkAgent } from "../lib/agents/check.mjs";
import { readSubmission } from "../lib/agents/submission.mjs";

const id = process.argv.slice(2).find((a) => !a.startsWith("--"));
if (!id || !agentFolders().some((f) => f.id === id)) {
  console.error(`usage: pnpm agent:check <id>  (agents here: ${agentFolders().map((f) => f.id).join(", ") || "none"})`);
  process.exit(2);
}
const dir = join(AGENTS_ROOT, id);
if (readSubmission(dir)) {
  console.error("this is a submitted agent: it is checked by pnpm agent:review, in the review container");
  process.exit(2);
}
const r = await checkAgent({ id, dir });

console.log(`1. checks: ${r.problems.length === 0 ? "ok" : "FAIL"}`);
for (const p of r.problems) console.log(`   - ${p}`);
for (const w of r.warnings) console.log(`   warning: ${w}`);
console.log(`2. sandbox build: ${r.bundleProblems.length === 0 ? `ok (${Math.ceil(r.bundle.bytes / 1024)} KB)` : "FAIL"}`);
for (const p of r.bundleProblems) console.log(`   - ${p}`);
const toRead = r.flags.filter((f) => f.level === "read");
console.log(`3. review: ${toRead.length === 0 ? "nothing a person must read" : `${toRead.length} place(s) a person will read (slower review)`}\n`);
// the parts about earlier reviews mean nothing before the first submission
const report = r.report
  .replace(/^# Review of/, "# What the review will show for")
  .replace(/Commit: .*\nFirst review\.\n\n/, "")
  .replace(/## Changed since the last review \(0\)\n\n\n/, "");
console.log(report);
if (!r.ok) {
  console.error(`${id} is not ready: fix the problems above.`);
  process.exit(1);
}
console.log(`${id} is ready to submit${toRead.length ? "; to make the review faster, avoid the places listed under \"To read\" where the agent does not need them" : ""}.`);
