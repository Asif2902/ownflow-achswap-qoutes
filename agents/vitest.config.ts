import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// A submitted agent (somebody else's code: <id>/submission.json) runs its tests only inside the review container (pnpm agent:review sets
// OWNFLOW_AGENT_REVIEW=1 there), never on a PC with a settings file and a network.
const here = dirname(fileURLToPath(import.meta.url));
const submitted = process.env.OWNFLOW_AGENT_REVIEW === "1" ? [] : readdirSync(here).filter((n) => existsSync(join(here, n, "submission.json"))).map((n) => `${n}/**`);

export default defineConfig({
  test: {
    // every agent's own tests: agents/<id>/test/*.test.ts, and the shared helpers' tests in agents/_lib
    include: ["*/test/**/*.test.ts", "_lib/**/*.test.ts"],
    exclude: ["_template/**", "node_modules/**", "dist/**", ...submitted],
  },
});
