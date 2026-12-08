// The agent build, as functions: discover the folders, load and validate every agent, make the manifests and the registry. The CLIs in scripts/agents/ call these;
// scripts/agents.test.mjs tests them on temporary folders. Loading an agent.ts needs the tsx loader (`node --import tsx`).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { displayProblems, flagFor, isAgentDefinition, resourceKinds, scanText, toManifest, urlsOutsidePermissions } from "@ownflow/agent-sdk";
import { checkRelease, releaseSchemas } from "./compat.mjs";
import { isPlatformRepo, PACKAGE_FILE, readAgentDeps } from "./deps.mjs";
import { readReview, REVIEW_FILE } from "./inspect.mjs";
import { scanAgentTree } from "./scan-imports.mjs";
import { readSubmission, SUBMISSION_FILE } from "./submission.mjs";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const AGENTS_ROOT = join(REPO_ROOT, "agents");
/** A submitted agent's reviewed build (bundle.mjs writes it in the review container): the only form of its code the server uses. */
export const SANDBOX_DIR = "sandbox";
export const BUNDLE_FILE = "agent.bundle.js";
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The agent folders: every directory with an agent.ts whose name does not start with "_" or ".". */
export function agentFolders(root = AGENTS_ROOT) {
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((n) => !n.startsWith("_") && !n.startsWith(".") && n !== "node_modules" && n !== "dist" && statSync(join(root, n)).isDirectory() && existsSync(join(root, n, "agent.ts")))
    .sort()
    .map((id) => ({ id, dir: join(root, id) }));
}

/** `agents/<id>/legacy/<major>/agent.ts`: the code of an older major, kept so instances pinned to it keep running. */
export function legacyFolders(dir) {
  const base = join(dir, "legacy");
  if (!existsSync(base)) return [];
  return readdirSync(base)
    .filter((n) => /^\d+$/.test(n) && existsSync(join(base, n, "agent.ts")))
    .map((n) => ({ major: Number(n), dir: join(base, n) }))
    .sort((a, b) => a.major - b.major);
}

let loadCount = 0;
export async function loadDefinition(file) {
  // a fresh copy each time (the file may have changed since it was last imported in this process)
  const mod = await import(`${pathToFileURL(file).href}?v=${Date.now()}-${loadCount++}`);
  return mod.default;
}

function listFiles(dir, skip) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (!skip.has(name)) out.push(...listFiles(p, skip));
    } else out.push(p);
  }
  return out;
}

/** A hash of everything that runs or is shown: sources, README, icon (not the tests, the release lock or the generated manifest). */
export function contentHash(dir) {
  const h = createHash("sha256");
  for (const f of listFiles(dir, new Set(["test", "node_modules", "dist", SANDBOX_DIR]))) {
    const name = relative(dir, f).split(sep).join("/");
    if (name === "manifest.json" || name === "releases.json" || name === SUBMISSION_FILE) continue;
    h.update(name).update("\0").update(readFileSync(f)).update("\0");
  }
  return h.digest("hex");
}

export const readReleases = (dir) => {
  const f = join(dir, "releases.json");
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")).releases ?? [] : [];
};

const SVG_BAD = [/<script/i, /\son[a-z]+\s*=/i, /javascript:/i, /<foreignObject/i, /<iframe/i, /<image\b/i, /(?:href|src)\s*=\s*["']?\s*(?:https?:|data:)/i, /@import/i, /url\(\s*["']?\s*https?:/i];

/**
 * Every rule an agent folder must pass. `def` is the loaded definition, `manifest` its generated manifest. Returns `{ problems, warnings }`: a problem fails the
 * build, a warning is shown (a reviewer should look at it).
 */
export function validateAgent({ id, dir, def, manifest, libRoot, requireReleased = false, legacyMajors = [], platformRepo = isPlatformRepo(REPO_ROOT) }) {
  const problems = [];
  const warnings = [];
  if (!isAgentDefinition(def)) return { problems: [`agent.ts must export default defineAgent({...})`], warnings };
  if (def.id !== id) problems.push(`the id "${def.id}" must equal the folder name "${id}"`);

  const readme = join(dir, "README.md");
  if (!existsSync(readme)) problems.push("README.md is missing");
  else {
    const text = readFileSync(readme, "utf8");
    if (text.trim().length < 80) problems.push("README.md is too short (say what it returns, its settings and where the data comes from)");
    for (const hit of scanText(text)) problems.push(`README.md reads like advice: "${hit}"`);
  }

  const icon = join(dir, "icon.svg");
  if (!existsSync(icon)) problems.push("icon.svg is missing");
  else {
    const svg = readFileSync(icon, "utf8");
    if (!/<svg[\s>]/i.test(svg)) problems.push("icon.svg is not an SVG");
    if (svg.length > 20_000) problems.push("icon.svg is larger than 20 KB");
    for (const re of SVG_BAD) if (re.test(svg)) problems.push(`icon.svg contains something not allowed (${re.source})`);
  }

  if (!existsSync(join(dir, "test", "agent.test.ts"))) problems.push("test/agent.test.ts is missing");
  const external = def.permissions.rpc.length > 0 || def.permissions.fetch === "any-public" || def.permissions.fetch.length > 0 || def.permissions.llm !== false || (def.permissions.providers?.length ?? 0) > 0;
  const fixtureDir = join(dir, "test", "fixtures");
  const fixtureFiles = existsSync(fixtureDir) ? readdirSync(fixtureDir).filter((n) => n.endsWith(".json")) : [];
  if (external && fixtureFiles.length === 0) problems.push("test/fixtures/ has no recorded fixture (run pnpm agent:record " + id + " '<input json>')");

  // the agent's own libraries (package.json + lockfile); the platform's own agents run in process and keep to agents/package.json
  const submission = readSubmission(dir);
  const libs = readAgentDeps(dir);
  problems.push(...libs.problems);
  warnings.push(...libs.warnings);
  if (platformRepo && !submission && existsSync(join(dir, PACKAGE_FILE))) problems.push(`${PACKAGE_FILE}: a platform agent runs in the server's process and uses only the libraries of agents/package.json`);
  if (Object.keys(libs.deps).length > 0) warnings.push(`brings libraries: ${Object.entries(libs.deps).map(([n, v]) => `${n}@${v}`).join(", ")} (they run only in the sandbox)`);
  for (const p of scanAgentTree(dir, libRoot, libs.deps)) problems.push(p);

  // a submitted agent says whose it is; a broken binding must never turn it into an agent for everybody
  if (submission?.error) problems.push(`${SUBMISSION_FILE}: ${submission.error}`);
  // the platform's data provider keys are for the platform's own agents (the gateway refuses them at run time too)
  if (submission && (def.permissions.providers?.length ?? 0) > 0) problems.push("a submitted agent may not use permissions.providers: the platform's keys serve only its own agents");

  // the words the agent says about itself obey the data-only rule too
  const texts = [def.name, def.description, ...def.dataSources, ...manifest.commands.map((c) => c.description), ...manifest.presets.flatMap((p) => [p.name, p.description])];
  const addFromSchema = (schema) => {
    const walk = (n) => {
      if (!n || typeof n !== "object") return;
      if (typeof n["x-label"] === "string") texts.push(n["x-label"]);
      if (typeof n["x-help"] === "string") texts.push(n["x-help"]);
      for (const v of Object.values(n)) if (v && typeof v === "object") walk(v);
    };
    walk(schema);
  };
  addFromSchema(manifest.options);
  addFromSchema(manifest.resources);
  for (const c of manifest.commands) addFromSchema(c.inputSchema);
  for (const t of texts) for (const hit of scanText(t)) problems.push(`"${t.slice(0, 60)}" reads like advice: "${hit}"`);

  for (const c of manifest.commands) for (const p of displayProblems(c.display, c.outputSchema)) problems.push(`command ${c.name}: ${p}`);

  // a new instance starts from the defaults, so the options and the resources must parse from nothing
  if (!def.options.safeParse({}).success) problems.push("options must have a default for every field (a new instance starts from {})");
  if (!def.resources.safeParse({}).success) problems.push("resources must have a default for every field (a new instance starts from {})");

  // a list of URLs can only point at hosts the agent may call, and presets may only offer such URLs
  const kinds = resourceKinds(manifest.resources);
  const urlKeys = Object.keys(kinds).filter((k) => kinds[k] === "urlList");
  if (urlKeys.length > 0 && def.permissions.fetch !== "any-public" && def.permissions.fetch.length === 0) problems.push(`resources ${urlKeys.join(", ")} hold URLs but permissions.fetch declares no host`);
  for (const p of def.presets) for (const k of urlKeys) {
    const outside = urlsOutsidePermissions(Array.isArray(p.resources?.[k]) ? p.resources[k] : [], def.permissions);
    if (outside.length > 0) problems.push(`preset ${p.id}: ${outside[0]} is not on a host the agent may call`);
  }

  // labels make the generated forms readable
  for (const [name, schema] of [["options", manifest.options], ["resources", manifest.resources], ...manifest.commands.map((c) => [`commands.${c.name}.input`, c.inputSchema])]) {
    for (const [key, prop] of Object.entries(schema.properties ?? {})) if (!prop["x-label"]) warnings.push(`${name}.${key} has no label: build the field with s.* so the form can show it`);
  }
  if (def.permissions.fetch === "any-public") warnings.push('permissions.fetch is "any-public": a reviewer must confirm the agent needs to fetch user-chosen pages');
  if (def.permissions.llm && def.permissions.llm.maxInputChars > 20_000) warnings.push("permissions.llm.maxInputChars is large: a model call can cost a lot");

  // secrets: where each may go is what a reviewer checks (the service's own hosts, not the author's), and a key must never be written in the code
  for (const s of def.secrets ?? []) {
    warnings.push(s.kind === "privateKey" ? `secret ${s.name} is a private key: a reviewer must read every use of it in the code` : `secret ${s.name} may be sent to ${s.hosts.join(", ")}: a reviewer must confirm these hosts belong to the service the key is for`);
  }
  for (const hit of keysInCode(dir)) warnings.push(`${hit.file} looks like it holds a key (${hit.kind}): put it in s.secret and .env (AGENT_SECRET_<NAME>), never in the code`);

  // the release lock
  const releases = readReleases(dir);
  const verdict = checkRelease({
    releases,
    current: { version: def.version, schemas: releaseSchemas(manifest) },
    requireReleased,
    hasLegacyFor: (major) => legacyMajors.includes(major),
  });
  problems.push(...verdict.problems);
  warnings.push(...verdict.notes);
  return { problems, warnings };
}

/** Text that looks like a real key, by the shapes the big services use. A hint for the author and the reviewer, not a proof: test files and fixtures are skipped. */
const KEY_SHAPES = [
  // 32 bytes of hex alone are also event topics and market ids: only next to a name that says what it is
  ["a private key", /(private|priv|secret|signer|mnemonic|pk)\w*["']?\s*[:=]\s*["'`](0x)?[0-9a-fA-F]{64}["'`]/i],
  ["a Stripe-style secret key", /\b[sr]k_live_[0-9A-Za-z]{10,}/],
  ["an OpenAI-style key", /\bsk-[A-Za-z0-9_-]{20,}/],
  ["an Anthropic key", /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ["an AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["a GitHub token", /\bgh[pousr]_[A-Za-z0-9]{30,}/],
  ["a Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
];

export function keysInCode(dir) {
  const hits = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) {
        if (!["test", "node_modules", SANDBOX_DIR, "legacy"].includes(name)) walk(p);
      } else if (/\.(ts|mts|js|mjs|json)$/.test(name) && !/\.test\./.test(name)) {
        const text = readFileSync(p, "utf8");
        for (const [kind, re] of KEY_SHAPES) if (re.test(text)) hits.push({ file: relative(dir, p).split(sep).join("/"), kind });
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return hits;
}

export function makeManifest({ id, dir, def }) {
  return toManifest(def, {
    readme: existsSync(join(dir, "README.md")) ? readFileSync(join(dir, "README.md"), "utf8") : "",
    icon: existsSync(join(dir, "icon.svg")) ? readFileSync(join(dir, "icon.svg"), "utf8") : "",
    contentHash: contentHash(dir),
    flag: flagFor(id),
  });
}

/**
 * A submitted agent as the registry build sees it, WITHOUT running its code: the reviewed manifest and bundle, checked to belong together and to the
 * source in the folder (a source changed after the review, or a bundle swapped, fails the build).
 */
export function sandboxEntry({ id, dir, requireReleased = false }) {
  const problems = [];
  const base = join(dir, SANDBOX_DIR);
  const files = ["manifest.json", "bundle.json", BUNDLE_FILE].map((n) => join(base, n));
  if (files.some((f) => !existsSync(f))) return { problems: [`${SANDBOX_DIR}/ is missing or incomplete: run pnpm agent:review ${id}`] };
  let manifest;
  let info;
  try {
    manifest = JSON.parse(readFileSync(files[0], "utf8"));
    info = JSON.parse(readFileSync(files[1], "utf8"));
  } catch {
    return { problems: [`${SANDBOX_DIR}/manifest.json or bundle.json is not JSON`] };
  }
  if (manifest?.id !== id) problems.push(`${SANDBOX_DIR}/manifest.json is for "${manifest?.id}", not "${id}"`);
  if (sha256(readFileSync(files[2])) !== info?.sha256) problems.push(`${SANDBOX_DIR}/${BUNDLE_FILE} does not match its hash: run pnpm agent:review ${id} again`);
  if (manifest?.contentHash !== contentHash(dir)) problems.push(`the source changed after the review: run pnpm agent:review ${id} again`);
  // the review record says a person (or the automatic checks, with nothing to read) passed exactly this source and this bundle
  const review = readReview(dir);
  if (!review) problems.push(`${SANDBOX_DIR}/${REVIEW_FILE} is missing: the review did not finish (run pnpm agent:review ${id}, and accept what it shows)`);
  else if (review.contentHash !== manifest?.contentHash || review.bundleSha256 !== info?.sha256) problems.push(`${SANDBOX_DIR}/${REVIEW_FILE} is for another version: run pnpm agent:review ${id} again`);
  if (existsSync(join(dir, "legacy"))) problems.push("a submitted agent keeps no legacy code");
  const submission = readSubmission(dir);
  if (!submission?.value) problems.push(`${SUBMISSION_FILE}: ${submission?.error ?? "missing"}`);
  if ((manifest?.permissions?.providers?.length ?? 0) > 0) problems.push("a submitted agent may not use permissions.providers: the platform's keys serve only its own agents");
  if (problems.length === 0) {
    const verdict = checkRelease({ releases: readReleases(dir), current: { version: manifest.version, schemas: releaseSchemas(manifest) }, requireReleased, hasLegacyFor: () => false });
    problems.push(...verdict.problems);
  }
  return { problems, manifest, submission: submission?.value };
}

/**
 * The generated TypeScript the gateway imports: the manifests as data, and the registry with a static import of every PLATFORM agent (so tsc and Docker
 * bundle them). A submitted agent is never imported: its row names the reviewed bundle the sandbox runs.
 */
export function registrySources(entries) {
  const header = "// GENERATED by `pnpm agents:build`. Do not edit: it is rewritten on every build.\n";
  const manifests = `${header}import type { Manifest } from "@ownflow/agent-sdk";\n\nexport const MANIFESTS: Record<string, Manifest> = ${JSON.stringify(Object.fromEntries(entries.map((e) => [e.key, e.manifest])), null, 1)};\n`;
  const imports = entries.map((e, i) => (e.sandbox ? null : `import a${i} from "${e.importPath}";`)).filter(Boolean).join("\n");
  const binding = (s) => (s ? ` submission: ${JSON.stringify({ owner: s.owner, vault: s.vault })},` : "");
  // the bundle stays in the agents package's source tree (agents/<id>/sandbox/), two levels up from dist/_generated
  const code = (e, i) => (e.sandbox ? `sandbox: { bundleFile: fileURLToPath(new URL(${JSON.stringify(`../../${e.manifest.id}/${SANDBOX_DIR}/${BUNDLE_FILE}`)}, import.meta.url)) }` : `agent: a${i} as unknown as AgentDefinition`);
  const rows = entries.map((e, i) => `  { key: ${JSON.stringify(e.key)}, id: ${JSON.stringify(e.manifest.id)}, version: ${JSON.stringify(e.manifest.version)}, major: ${e.manifest.version.split(".")[0]}, legacy: ${e.legacy ? "true" : "false"},${binding(e.submission)} manifest: MANIFESTS[${JSON.stringify(e.key)}]!, ${code(e, i)} },`).join("\n");
  const urlImport = entries.some((e) => e.sandbox) ? `import { fileURLToPath } from "node:url";\n` : "";
  const registry = `${header}${urlImport}import type { AgentDefinition, Manifest } from "@ownflow/agent-sdk";\n${imports}\nimport { MANIFESTS } from "./manifests.js";\n\nexport interface RegisteredAgent {\n  /** "id" for the current code of an agent, "id@major" for the kept code of an older major. */\n  key: string;\n  id: string;\n  version: string;\n  major: number;\n  legacy: boolean;\n  manifest: Manifest;\n  /** The code, for the platform's own agents (they run in process). */\n  agent?: AgentDefinition;\n  /** A submitted agent's reviewed bundle: it runs only in the sandbox, never in process. */\n  sandbox?: { bundleFile: string };\n  /** Set for a submitted agent: only this wallet may make agents from it, paying into this vault. */\n  submission?: { owner: string; vault: string };\n}\n\nexport const REGISTRY: RegisteredAgent[] = [\n${rows}\n];\n\nexport { MANIFESTS };\n`;
  return { manifests, registry };
}

/**
 * A submitted agent's libraries are installed only in the review container (its bundle carries them), never here or in the image. Its source is still in
 * the agents package that tsc compiles, so each of those libraries is declared as a module of unknown type: the source typechecks, and nothing imports it.
 */
export function submittedLibsDeclarations(entries) {
  const names = [...new Set(entries.filter((e) => e.sandbox).flatMap((e) => Object.keys(readAgentDeps(e.dir).deps)))].sort();
  const lines = names.flatMap((n) => [`declare module ${JSON.stringify(n)};`, `declare module ${JSON.stringify(`${n}/*`)};`]);
  // a script file (no import or export): only there is `declare module "x";` a module of its own and not an augmentation
  return `// Generated by pnpm agents:build. The libraries of submitted agents (they run only in the sandbox, from the reviewed bundle).\n${lines.join("\n")}\n`;
}

/** Discovers, loads, validates and (unless `check`) writes manifests + registry under `<root>/_generated`. */
export async function buildAgents({ root = AGENTS_ROOT, only, check = false, requireReleased = false, loadSubmitted = false } = {}) {
  const libRoot = join(root, "_lib");
  const found = agentFolders(root).filter((f) => !only || f.id === only);
  const results = [];
  const entries = [];
  const ids = new Set();
  for (const { id, dir } of found) {
    // somebody else's code is never loaded here (this runs on the PC and in the image build): only its reviewed bundle and manifest are read.
    // `loadSubmitted` is for the review container alone (no network, no settings file), where the code is loaded to be checked in full.
    if (!loadSubmitted && existsSync(join(dir, SUBMISSION_FILE))) {
      const s = sandboxEntry({ id, dir, requireReleased });
      if (s.manifest && ids.has(s.manifest.id)) s.problems.push(`the id "${s.manifest.id}" is used by another agent`);
      if (s.manifest) ids.add(s.manifest.id);
      results.push({ id, problems: s.problems, warnings: [] });
      if (s.problems.length === 0) entries.push({ key: id, manifest: s.manifest, dir, legacy: false, submission: s.submission, sandbox: true });
      continue;
    }
    const legacy = legacyFolders(dir);
    let def;
    try {
      def = await loadDefinition(join(dir, "agent.ts"));
    } catch (e) {
      results.push({ id, problems: [`agent.ts could not be loaded: ${String(e?.message ?? e).split("\n")[0]}`], warnings: [] });
      continue;
    }
    if (isAgentDefinition(def) && ids.has(def.id)) results.push({ id, problems: [`the id "${def.id}" is used by another agent`], warnings: [] });
    if (isAgentDefinition(def)) ids.add(def.id);
    const manifest = isAgentDefinition(def) ? makeManifest({ id, dir, def }) : undefined;
    const verdict = manifest ? validateAgent({ id, dir, def, manifest, libRoot, requireReleased, legacyMajors: legacy.map((l) => l.major) }) : validateAgent({ id, dir, def, manifest: undefined, libRoot });
    results.push({ id, ...verdict });
    if (!manifest) continue;
    const submission = readSubmission(dir)?.value;
    entries.push({ key: id, manifest, importPath: `../${id}/agent.js`, dir, legacy: false, submission });
    for (const l of legacy) {
      try {
        const ldef = await loadDefinition(join(l.dir, "agent.ts"));
        if (!isAgentDefinition(ldef)) throw new Error("legacy/" + l.major + "/agent.ts must export default defineAgent({...})");
        entries.push({ key: `${id}@${l.major}`, manifest: makeManifest({ id, dir: l.dir, def: ldef }), importPath: `../${id}/legacy/${l.major}/agent.js`, dir: l.dir, legacy: true, submission });
      } catch (e) {
        results.at(-1).problems.push(`legacy/${l.major}: ${String(e?.message ?? e).split("\n")[0]}`);
      }
    }
  }
  const failed = results.some((r) => r.problems.length > 0);
  if (!check && !failed) {
    const out = join(root, "_generated");
    mkdirSync(out, { recursive: true });
    const { manifests, registry } = registrySources(entries);
    writeFileSync(join(out, "manifests.ts"), manifests);
    writeFileSync(join(out, "registry.ts"), registry);
    writeFileSync(join(out, "submitted-libs.d.ts"), submittedLibsDeclarations(entries));
    for (const e of entries) if (!e.legacy && !e.sandbox) writeFileSync(join(e.dir, "manifest.json"), `${JSON.stringify(e.manifest, null, 2)}\n`);
  }
  return { results, entries, failed };
}
