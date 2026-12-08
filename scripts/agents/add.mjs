// pnpm agent:add <id> <library>[@version] ...   add npm libraries to one agent (agents/<id>/package.json + package-lock.json, exact versions).
// Install scripts never run (--ignore-scripts). The libraries go into the agent's bundle and run in the sandbox, with no network, files or environment.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { agentFolders, REPO_ROOT } from "../lib/agents/core.mjs";
import { isPlatformRepo, PACKAGE_FILE, readAgentDeps, runNpm, writeEmptyPackage } from "../lib/agents/deps.mjs";

const [id, ...libs] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
if (!id || libs.length === 0) {
  console.error("usage: pnpm agent:add <id> <library>[@version] ...");
  process.exit(2);
}
if (isPlatformRepo(REPO_ROOT)) {
  console.error("the platform's own agents run in the server's process: add a library to agents/package.json after reviewing it (a submitted agent brings its own package.json)");
  process.exit(1);
}
const folder = agentFolders().find((f) => f.id === id);
if (!folder) {
  console.error(`no agent "${id}" in agents/`);
  process.exit(1);
}
// a name from the npm registry, with an optional version or tag (1.2.3, latest): never a URL, a path, a git repository or an alias.
// No shell character can pass (on Windows npm runs through a shell).
const SPEC = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(@[0-9A-Za-z.-]+)?$/;
const bad = libs.filter((l) => !SPEC.test(l));
if (bad.length > 0) {
  console.error(`not a library from the npm registry: ${bad.join(", ")}`);
  process.exit(1);
}
if (!existsSync(join(folder.dir, PACKAGE_FILE))) writeEmptyPackage(folder.dir, id);
const r = runNpm(["install", "--save-exact", "--ignore-scripts", "--no-audit", "--no-fund", ...libs], folder.dir);
if (r.status !== 0) process.exit(r.status ?? 1);

const { deps, problems, warnings } = readAgentDeps(folder.dir);
for (const w of warnings) console.warn(`warning: ${w}`);
if (problems.length > 0) {
  for (const p of problems) console.error(`problem: ${p}`);
  process.exit(1);
}
console.log(`\n${id} now uses: ${Object.entries(deps).map(([n, v]) => `${n}@${v}`).join(", ")}`);
console.log("Commit package.json and package-lock.json with the agent (node_modules stays out of git).");
