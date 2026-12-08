// A submitted agent: code somebody else wrote, added for ONE owner. `agents/<id>/submission.json` (written here, by the reviewer's
// import, never taken from the submitter) says whose it is: the wallet that may make agents from it and the vault they pay into.
//
// The import only READS the submitted files: it never loads or runs them. A person reads the code before anything executes it.
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { allowedImport, LOCK_FILE, readAgentDeps } from "./deps.mjs";
import { scanAgentTree, scanSource } from "./scan-imports.mjs";

export const SUBMISSION_FILE = "submission.json";
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const REPO = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const COMMIT = /^[0-9a-f]{40}$/;
const ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const MAX_FILE = 200_000;
const MAX_TOTAL = 600_000;
/** The lockfile of the agent's libraries: its own cap, not counted in the total. */
const MAX_LOCK = 1_000_000;

const same = (a, b) => a.toLowerCase() === b.toLowerCase();

/** The binding of a submitted agent, or why it is not one. */
export function parseSubmission(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "it must be an object" };
  const { owner, vault, repo, commit, ...rest } = value;
  if (Object.keys(rest).length > 0) return { error: `unknown field ${Object.keys(rest)[0]}` };
  if (typeof owner !== "string" || !ADDRESS.test(owner)) return { error: "owner must be a wallet address" };
  if (typeof vault !== "string" || !ADDRESS.test(vault)) return { error: "vault must be a vault address" };
  if (same(owner, vault)) return { error: "owner and vault are the same address" };
  if (typeof repo !== "string" || !REPO.test(repo)) return { error: "repo must be https://github.com/<owner>/<name>" };
  if (typeof commit !== "string" || !COMMIT.test(commit)) return { error: "commit must be the full 40-character commit hash" };
  return { value: { owner, vault, repo, commit } };
}

/** undefined for a platform template, `{ value }` for a submitted agent, `{ error }` for a broken file. */
export function readSubmission(dir) {
  const file = join(dir, SUBMISSION_FILE);
  if (!existsSync(file)) return undefined;
  try {
    return parseSubmission(JSON.parse(readFileSync(file, "utf8")));
  } catch (e) {
    return { error: `not readable JSON (${e.message})` };
  }
}

/** Which submitted files may come in: the agent, its text and icon, its helpers, its tests with their fixtures, and older majors. */
const ALLOWED_FILES = [/^agent\.ts$/, /^README\.md$/, /^icon\.svg$/, /^lib\/[\w./-]+\.ts$/, /^test\/[\w./-]+\.ts$/, /^test\/fixtures\/[\w./-]+\.(json|gitkeep)$/, /^test\/fixtures\/\.gitkeep$/, /^legacy\/\d+\/(agent\.ts|README\.md|icon\.svg|lib\/[\w./-]+\.ts)$/, /^package\.json$/, /^package-lock\.json$/];
/** Left behind without a word: build output and the submitter's own release record (the platform writes its own). */
const IGNORED = new Set(["node_modules", "dist", "manifest.json", "releases.json", ".DS_Store"]);

/** The files of a submitted folder that would be copied, and what makes it unacceptable. Nothing is executed. */
export function submittedFiles(dir) {
  const files = [];
  const problems = [];
  let total = 0;
  (function walk(d) {
    for (const name of readdirSync(d).sort()) {
      if (IGNORED.has(name)) continue;
      const p = join(d, name);
      const rel = relative(dir, p).split(sep).join("/");
      const st = lstatSync(p);
      if (st.isSymbolicLink()) problems.push(`${rel}: a link is not allowed`);
      else if (st.isDirectory()) walk(p);
      else if (rel === SUBMISSION_FILE) problems.push(`${rel}: the platform writes this file, a submission must not contain it`);
      else if (rel.includes("..") || rel.endsWith(".d.ts") || !ALLOWED_FILES.some((re) => re.test(rel))) problems.push(`${rel}: this file does not belong in an agent`);
      else if (rel === LOCK_FILE) {
        if (st.size > MAX_LOCK) problems.push(`${rel}: larger than ${MAX_LOCK / 1000} KB`);
        files.push(rel);
      } else {
        total += st.size;
        if (st.size > MAX_FILE) problems.push(`${rel}: larger than ${MAX_FILE / 1000} KB`);
        files.push(rel);
      }
    }
  })(dir);
  if (total > MAX_TOTAL) problems.push(`the agent is larger than ${MAX_TOTAL / 1000} KB`);
  if (!files.includes("agent.ts")) problems.push("agent.ts is missing");
  return { files, problems };
}

/** Tests run on the reviewer's machine and in CI, so they are held to a short list too (the agent's own code is scanned by scanAgentTree). */
const TEST_PACKAGES = [/^@ownflow\/agent-sdk(\/testing)?$/, /^vitest$/, /^node:url$/, /^zod$/, /^viem$/, /^viem\/[a-z0-9/-]+$/];
/** `deps`: the libraries of the agent's package.json, which its tests may import too. */
export function scanTests(dir, files, libRoot, deps = {}) {
  const problems = [];
  for (const rel of files.filter((f) => f.startsWith("test/") && f.endsWith(".ts"))) {
    const file = join(dir, rel);
    const { imports, problems: found } = scanSource(readFileSync(file, "utf8"), `${basename(dir)}/${rel}`);
    problems.push(...found);
    for (const spec of imports) {
      if (spec.startsWith(".")) {
        const target = resolve(dirname(file), spec);
        const within = (root) => target === root || target.startsWith(root + sep);
        if (!within(resolve(dir)) && !within(resolve(libRoot))) problems.push(`${rel}: the import "${spec}" leaves the agent folder`);
      } else if (!TEST_PACKAGES.some((re) => re.test(spec)) && !allowedImport(spec, deps)) problems.push(`${rel}: a test may not import "${spec}"`);
    }
  }
  return problems;
}

/**
 * Adds the submitted agent in `from` to `root` for one wallet and vault. `chain` answers from the blockchain
 * (`isVault(vault)`, `vaultOwner(vault)`). A new version of an agent that is already there must be for the same wallet and vault.
 * Throws, leaving `root` as it was, when anything is wrong.
 */
export async function importSubmission({ from, root, wallet, vault, repo, commit, chain }) {
  const source = resolve(from);
  const id = basename(source);
  if (!ID.test(id) || id.length < 3 || id.length > 40) throw new Error(`"${id}" is not an agent id (kebab-case, 3 to 40 characters)`);
  const binding = parseSubmission({ owner: wallet, vault, repo, commit });
  if (binding.error) throw new Error(binding.error);

  const target = join(root, id);
  const existing = existsSync(target) ? readSubmission(target) : undefined;
  if (existsSync(target)) {
    if (!existing?.value) throw new Error(`"${id}" is already an agent of the platform: the submitter must choose another id`);
    if (!same(existing.value.owner, wallet) || !same(existing.value.vault, vault)) throw new Error(`"${id}" belongs to another wallet or vault`);
  }

  const { files, problems } = submittedFiles(source);
  if (problems.length > 0) throw new Error(problems.join("\n"));

  if (!(await chain.isVault(vault))) throw new Error(`${vault} is not a vault of this deployment`);
  const owner = await chain.vaultOwner(vault);
  if (!owner || !same(owner, wallet)) throw new Error(`the vault ${vault} belongs to ${owner ?? "nobody"}, not to ${wallet}`);

  // staged inside the agents folder (a "_" name is not an agent), so the agent's relative imports of _lib resolve as they will later
  const staging = join(root, `_import-${id}`);
  rmSync(staging, { recursive: true, force: true });
  try {
    for (const rel of files) {
      mkdirSync(dirname(join(staging, rel)), { recursive: true });
      cpSync(join(source, rel), join(staging, rel));
    }
    const libRoot = join(root, "_lib");
    const libs = readAgentDeps(staging);
    const found = [...libs.problems, ...scanAgentTree(staging, libRoot, libs.deps), ...scanTests(staging, files, libRoot, libs.deps)];
    if (found.length > 0) throw new Error(found.join("\n").replaceAll(`_import-${id}`, id));
    // the platform's release record stays; everything else is the submitted version
    const releases = join(target, "releases.json");
    if (existsSync(releases)) cpSync(releases, join(staging, "releases.json"));
    // and so does the last review: the next one shows what changed and does not ask again about lines a person already accepted
    const review = join(target, "sandbox", "review.json");
    if (existsSync(review)) {
      mkdirSync(join(staging, "sandbox"), { recursive: true });
      cpSync(review, join(staging, "sandbox", "review.json"));
    }
    writeFileSync(join(staging, SUBMISSION_FILE), `${JSON.stringify(binding.value, null, 2)}\n`);
    rmSync(target, { recursive: true, force: true });
    cpSync(staging, target, { recursive: true });
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return { id, files, update: Boolean(existing) };
}
