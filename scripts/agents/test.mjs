// pnpm agent:test [id]   run the tests of one agent (or all of them)
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { AGENTS_ROOT, agentFolders } from "../lib/agents/core.mjs";
import { ensureAgentDeps } from "../lib/agents/deps.mjs";

const id = process.argv.slice(2).find((a) => !a.startsWith("--"));
const filter = id ? [`${id}/`] : [];
// each agent's own libraries, installed from its lockfile on a fresh clone. A submitted agent (somebody else's) is installed only in the review container.
for (const f of agentFolders().filter((f) => !id || f.id === id)) {
  if (existsSync(join(f.dir, "submission.json"))) continue;
  const problems = ensureAgentDeps(f.dir);
  if (problems.length) {
    console.error(`${f.id}: ${problems.join("; ")}`);
    process.exit(1);
  }
}
const child = spawn("pnpm", ["exec", "vitest", "run", ...filter], { cwd: AGENTS_ROOT, stdio: "inherit", shell: true });
child.on("exit", (code) => process.exit(code ?? 1));
