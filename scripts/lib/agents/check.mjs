// `pnpm agent:check <id>`: before submitting, what the platform's review will say. Three steps on the developer's own agent:
//   1. every rule `agent:validate` checks
//   2. the automatic review's report (inspect.mjs): the places a person at the platform will have to read, and the notes
//   3. the sandbox bundle the platform builds (a library that needs a Node.js module, or a bundle over 8 MB, fails here and not at review)
// The bundle goes to a temporary folder and is removed: nothing is written next to the agent. The library audit is the review's (it needs a network).
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleAgent } from "./bundle.mjs";
import { buildAgents } from "./core.mjs";
import { inspectFolder, manifestFlags, renderReport } from "./inspect.mjs";

export async function checkAgent({ id, dir, root }) {
  const { results } = await buildAgents({ ...(root ? { root } : {}), only: id, check: true });
  const validation = results.find((r) => r.id === id) ?? { problems: [`no agent "${id}"`], warnings: [] };
  const read = inspectFolder(dir);
  const out = mkdtempSync(join(tmpdir(), `ownflow-check-${id}-`));
  try {
    const bundleProblems = validation.problems.length === 0 ? await bundleAgent({ id, dir, out }) : ["not built: fix the problems above first"];
    let manifest, bundle;
    if (bundleProblems.length === 0) {
      manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
      bundle = JSON.parse(readFileSync(join(out, "bundle.json"), "utf8"));
    }
    const flags = [...read.flags, ...(manifest ? manifestFlags(manifest, read.urls) : [])];
    const report = renderReport({ id, version: manifest?.version, commit: "(not submitted yet)", flags, changed: [], removed: [], token: null, previous: null });
    return { problems: validation.problems, warnings: validation.warnings, bundleProblems, bundle, flags, report, ok: validation.problems.length === 0 && bundleProblems.length === 0 };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}
