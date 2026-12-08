// The npm libraries an agent may bring (agents/<id>/package.json + package-lock.json). Any library from the npm registry, held to rules that close
// the risks of INSTALLING it: exact versions, the registry only, an integrity hash for every package, and install scripts never run (--ignore-scripts
// everywhere). What a library DOES when it runs is the sandbox's business: a submitted agent's bundle runs in Deno with no permission at all.
// The platform's own agents run in process, so they keep to the libraries of agents/package.json (a platform agent with its own package.json is refused).
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { join } from "node:path";

export const PACKAGE_FILE = "package.json";
export const LOCK_FILE = "package-lock.json";
export const MAX_DEPS = 15;
export const MAX_NODE_MODULES_BYTES = 50_000_000;
export const REGISTRY = "https://registry.npmjs.org/";

/** What the platform gives every agent: never listed in an agent's own package.json (a second zod would break the SDK's schema checks). */
export const PLATFORM_PACKAGES = ["@ownflow/agent-sdk", "zod", "viem"];
const PLATFORM_SPECIFIERS = [/^@ownflow\/agent-sdk$/, /^zod$/, /^viem$/, /^viem\/[a-z0-9/-]+$/];

const NAME = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const EXACT = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const PACKAGE_KEYS = new Set(["name", "version", "private", "type", "description", "license", "dependencies"]);
const BUILTINS = new Set(builtinModules.flatMap((m) => [m, m.split("/")[0]]));

/** True in the platform's repository (not in the public kit): there a platform agent may not bring its own libraries. */
export const isPlatformRepo = (repoRoot) => existsSync(join(repoRoot, "apps", "agent-api"));

const isBuiltin = (spec) => spec.startsWith("node:") || BUILTINS.has(spec) || BUILTINS.has(spec.split("/")[0]);

/** The package a bare specifier names: "a/b" -> "a", "@s/a/b" -> "@s/a". */
export function packageOf(spec) {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/** May agent code import this bare specifier? The platform's three, or a package of its own package.json (and its subpaths). Never a Node built-in. */
export function allowedImport(spec, deps = {}) {
  if (isBuiltin(spec)) return false;
  if (PLATFORM_SPECIFIERS.some((re) => re.test(spec))) return true;
  const name = packageOf(spec);
  if (!Object.hasOwn(deps, name)) return false;
  const sub = spec.slice(name.length);
  return sub === "" || (/^\/[\w./@-]+$/.test(sub) && !sub.split("/").includes(".."));
}

function readJson(file, label, problems) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    problems.push(`${label} is not JSON`);
    return undefined;
  }
}

/**
 * An agent folder's libraries and what is wrong with them. No package.json: no libraries, no problem. Nothing is installed or run.
 * Returns { deps: {name: version}, problems, warnings }.
 */
export function readAgentDeps(dir) {
  const problems = [];
  const warnings = [];
  const pkgFile = join(dir, PACKAGE_FILE);
  const lockFile = join(dir, LOCK_FILE);
  if (!existsSync(pkgFile)) {
    if (existsSync(lockFile)) problems.push(`${LOCK_FILE} without ${PACKAGE_FILE}`);
    return { deps: {}, problems, warnings };
  }
  const pkg = readJson(pkgFile, PACKAGE_FILE, problems);
  if (!pkg) return { deps: {}, problems, warnings };
  if (typeof pkg !== "object" || Array.isArray(pkg)) return { deps: {}, problems: [`${PACKAGE_FILE} must be an object`], warnings };
  for (const k of Object.keys(pkg)) if (!PACKAGE_KEYS.has(k)) problems.push(`${PACKAGE_FILE}: "${k}" is not allowed (only dependencies; no scripts, devDependencies, overrides or bin)`);
  const raw = pkg.dependencies ?? {};
  if (typeof raw !== "object" || Array.isArray(raw)) problems.push(`${PACKAGE_FILE}: dependencies must be an object`);
  const deps = {};
  const entries = typeof raw === "object" && !Array.isArray(raw) ? Object.entries(raw) : [];
  if (entries.length > MAX_DEPS) problems.push(`${PACKAGE_FILE}: at most ${MAX_DEPS} libraries (${entries.length})`);
  for (const [name, version] of entries) {
    if (!NAME.test(name)) problems.push(`${PACKAGE_FILE}: "${name}" is not a package name`);
    else if (PLATFORM_PACKAGES.includes(name)) problems.push(`${PACKAGE_FILE}: "${name}" is given by the platform, remove it`);
    else if (isBuiltin(name)) problems.push(`${PACKAGE_FILE}: "${name}" has the name of a Node.js module`);
    else if (typeof version !== "string" || !EXACT.test(version)) problems.push(`${PACKAGE_FILE}: "${name}" must name one exact version from the npm registry (like 1.2.3), not "${version}"`);
    else deps[name] = version;
  }
  if (entries.length === 0) return { deps, problems, warnings };

  if (!existsSync(lockFile)) {
    problems.push(`${LOCK_FILE} is missing (pnpm agent:add writes it)`);
    return { deps, problems, warnings };
  }
  const lock = readJson(lockFile, LOCK_FILE, problems);
  if (!lock) return { deps, problems, warnings };
  if (lock.lockfileVersion !== 3 && lock.lockfileVersion !== 2) problems.push(`${LOCK_FILE}: lockfileVersion must be 2 or 3 (npm 7 or newer)`);
  const packages = lock.packages && typeof lock.packages === "object" ? lock.packages : {};
  const root = packages[""] ?? {};
  const lockDeps = root.dependencies ?? {};
  const same = Object.keys(lockDeps).length === entries.length && entries.every(([n, v]) => lockDeps[n] === v);
  if (!same || root.devDependencies || root.optionalDependencies) problems.push(`${LOCK_FILE} does not match ${PACKAGE_FILE}: run pnpm agent:add again`);
  for (const [path, p] of Object.entries(packages)) {
    if (path === "") continue;
    if (!path.startsWith("node_modules/") || path.split("/").includes("..")) {
      problems.push(`${LOCK_FILE}: "${path}" is not a package from the registry`);
      continue;
    }
    if (p.link) problems.push(`${LOCK_FILE}: "${path}" is a link, not a package from the registry`);
    else if (typeof p.resolved !== "string" || !p.resolved.startsWith(REGISTRY)) problems.push(`${LOCK_FILE}: "${path}" does not come from ${REGISTRY}`);
    else if (typeof p.integrity !== "string" || !/^sha(256|384|512)-/.test(p.integrity)) problems.push(`${LOCK_FILE}: "${path}" has no integrity hash`);
    if (p.dev) problems.push(`${LOCK_FILE}: "${path}" is a dev dependency`);
    if (p.hasInstallScript) warnings.push(`${path.replace(/^.*node_modules\//, "")} has an install script: it is never run (--ignore-scripts); check the library works without it`);
  }
  for (const [name, version] of Object.entries(deps)) {
    if (packages[`node_modules/${name}`]?.version !== version) problems.push(`${LOCK_FILE}: "${name}" is not locked at ${version}`);
  }
  return { deps, problems, warnings };
}

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
/**
 * npm with install scripts off. On Windows npm is a .cmd, which Node runs only through a shell: there the command is one line, so every argument must be
 * a plain word (ours, or a library name add.mjs has checked); anything else is refused before a shell sees it.
 */
export function runNpm(args, cwd, stdio = "inherit") {
  const env = { ...process.env, npm_config_ignore_scripts: "true" };
  if (process.platform !== "win32") return spawnSync(npm, args, { cwd, stdio, env });
  if (!args.every((a) => /^[\w@./-]+$/.test(a))) throw new Error(`not a plain npm argument: ${args.find((a) => !/^[\w@./-]+$/.test(a))}`);
  return spawnSync([npm, ...args].join(" "), { cwd, stdio, env, shell: true });
}

function sizeOf(dir) {
  let total = 0;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) continue;
    total += st.isDirectory() ? sizeOf(p) : st.size;
  }
  return total;
}

/** Installs an agent's libraries from its lockfile, with no install script, and checks their size. Returns the problems (empty = done). */
export function installAgentDeps(dir) {
  const { deps, problems } = readAgentDeps(dir);
  if (problems.length > 0) return problems;
  if (Object.keys(deps).length === 0) return [];
  const r = runNpm(["ci", "--ignore-scripts", "--no-audit", "--no-fund"], dir);
  if (r.status !== 0) return ["npm ci failed"];
  const bytes = sizeOf(join(dir, "node_modules"));
  if (bytes > MAX_NODE_MODULES_BYTES) return [`the libraries take ${Math.round(bytes / 1e6)} MB, more than ${MAX_NODE_MODULES_BYTES / 1e6} MB`];
  return [];
}

/** For a fresh clone: installs the libraries when the agent has a package.json and nothing is installed yet. */
export function ensureAgentDeps(dir) {
  if (!existsSync(join(dir, PACKAGE_FILE)) || existsSync(join(dir, "node_modules"))) return [];
  return installAgentDeps(dir);
}

/** A new package.json for an agent that brings its first library. */
export function writeEmptyPackage(dir, id) {
  writeFileSync(join(dir, PACKAGE_FILE), `${JSON.stringify({ name: `agent-${id}`, private: true, dependencies: {} }, null, 2)}\n`);
}
