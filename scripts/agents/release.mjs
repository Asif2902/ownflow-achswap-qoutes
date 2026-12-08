// pnpm agent:release <id>   record the agent's current version and schemas in agents/<id>/releases.json (commit the file).
// After a release, a change to the schemas needs a new version, and inside the same major it must stay compatible (the build checks both).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFolders, loadDefinition, makeManifest, readReleases, legacyFolders } from "../lib/agents/core.mjs";
import { checkRelease, compareVersions, releaseSchemas, schemaHash } from "../lib/agents/compat.mjs";

const id = process.argv.slice(2).find((a) => !a.startsWith("--"));
if (!id) {
  console.error("usage: pnpm agent:release <id>");
  process.exit(2);
}
const folder = agentFolders().find((f) => f.id === id);
if (!folder) {
  console.error(`no agent "${id}" in agents/`);
  process.exit(1);
}
const def = await loadDefinition(join(folder.dir, "agent.ts"));
const manifest = makeManifest({ id, dir: folder.dir, def });
const schemas = releaseSchemas(manifest);
const releases = readReleases(folder.dir);
const legacy = legacyFolders(folder.dir).map((l) => l.major);

const existing = releases.find((r) => r.version === def.version);
if (existing) {
  if (schemaHash(existing.schemas) === schemaHash(schemas)) {
    console.log(`${id}@${def.version} is already released (nothing changed)`);
    process.exit(0);
  }
  console.error(`${id}@${def.version} was released with other schemas: bump the version first`);
  process.exit(1);
}
const verdict = checkRelease({ releases, current: { version: def.version, schemas }, requireReleased: false, hasLegacyFor: (m) => legacy.includes(m) });
if (verdict.problems.length > 0) {
  console.error(`cannot release ${id}@${def.version}:\n${verdict.problems.map((p) => `  - ${p}`).join("\n")}`);
  process.exit(1);
}
const next = [...releases, { version: def.version, releasedAt: new Date().toISOString().slice(0, 10), schemas }].sort((a, b) => compareVersions(a.version, b.version));
writeFileSync(join(folder.dir, "releases.json"), `${JSON.stringify({ id, releases: next }, null, 2)}\n`);
console.log(`released ${id}@${def.version} (agents/${id}/releases.json)`);
