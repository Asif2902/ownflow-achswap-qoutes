// A SUBMITTED agent, made ready for the sandbox: one JavaScript file (the agent, the SDK and their libraries, nothing to fetch, no Node built-ins),
// its manifest, and the file's hash. Made by `pnpm agent:bundle <id>` INSIDE the review container (no network, no settings file), because making the
// manifest runs the agent's code. The server never runs that code outside the sandbox: the registry build only reads these files (core.mjs sandboxEntry).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isAgentDefinition, SDK_VERSION } from "@ownflow/agent-sdk";
import { BUNDLE_FILE, loadDefinition, makeManifest, SANDBOX_DIR, sha256 } from "./core.mjs";
import { LOCK_FILE, readAgentDeps } from "./deps.mjs";

const MAX_BUNDLE_BYTES = 8_000_000;

/**
 * Builds agents/<id>/sandbox/{agent.bundle.js, manifest.json, bundle.json}. Returns the problems (empty = done). `out`: another folder (a developer's
 * `agent:check` and `agent:serve --sandbox` build into a temporary one, so nothing is written next to the agent).
 */
export async function bundleAgent({ id, dir, out = join(dir, SANDBOX_DIR) }) {
  const { build } = await import("esbuild");
  const def = await loadDefinition(join(dir, "agent.ts"));
  if (!isAgentDefinition(def)) return ["agent.ts must export default defineAgent({...})"];
  if (def.id !== id) return [`the id "${def.id}" must equal the folder name "${id}"`];
  const manifest = makeManifest({ id, dir, def });
  const libs = readAgentDeps(dir);
  if (libs.problems.length > 0) return libs.problems;

  const result = await build({
    stdin: {
      // the bundle's whole program: load the agent, then answer one job over stdin/stdout
      contents: `import agent from "./agent.ts";\nimport { serveAgent } from "@ownflow/agent-sdk/sandbox";\nawait serveAgent(agent);\n`,
      resolveDir: dir,
      loader: "ts",
      sourcefile: "sandbox-entry.ts",
    },
    bundle: true,
    format: "esm",
    // the browser builds of the libraries: Deno speaks the web's APIs (fetch, crypto, streams), and no Node built-in can be bundled in
    // (an import of node:fs, or a library's Node-only part, fails the build)
    platform: "browser",
    target: "es2022",
    legalComments: "none",
    write: false,
    logLevel: "silent",
  }).catch((e) => ({ errors: e.errors ?? [{ text: String(e?.message ?? e) }] }));
  if (result.errors?.length) return result.errors.map((e) => `bundle: ${e.text}`);
  const bytes = result.outputFiles[0].contents;
  if (bytes.length > MAX_BUNDLE_BYTES) return [`the bundle is ${bytes.length} bytes, more than ${MAX_BUNDLE_BYTES}`];

  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, BUNDLE_FILE), bytes);
  writeFileSync(join(out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(out, "bundle.json"), `${JSON.stringify({ sha256: sha256(bytes), bytes: bytes.length, sdk: SDK_VERSION, ...libsRecord(dir, libs.deps) }, null, 2)}\n`);
  return [];
}

/** What the bundle was built with: the agent's libraries and its lockfile's hash (nothing when it brings none). */
function libsRecord(dir, deps) {
  if (Object.keys(deps).length === 0) return {};
  const lock = join(dir, LOCK_FILE);
  return { libraries: deps, lockSha256: existsSync(lock) ? sha256(readFileSync(lock)) : null };
}
