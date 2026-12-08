// The release lock. An instance pins `agent@version`, and while a major version lives the code behind it may change, so a change inside one major must stay
// compatible with what the earlier releases promised. This compares the JSON Schemas of the last release with the current ones, structurally.
//
//   input / settings (what callers send, what owners saved): may only get MORE permissive. A new field must be optional or have a default, a value that was
//                    accepted must still be accepted (no enum shrinking, no tighter bounds, no type changes). Removing a field is allowed (zod ignores unknown keys).
//   output (what callers read): may only GROW. No field removed, none turned optional, no type changed.
import { createHash } from "node:crypto";

const typeOf = (s) => (Array.isArray(s?.type) ? [...s.type].sort().join("|") : (s?.type ?? null));
const hasDefault = (s) => s && Object.prototype.hasOwnProperty.call(s, "default");

function walk(o, n, path, kind, out) {
  if (!o || !n) return;
  const ot = typeOf(o);
  const nt = typeOf(n);
  // an integer is a number: widening integer -> number is fine for input, the other way round is not
  const widened = kind !== "output" && ot === "integer" && nt === "number";
  if (ot && nt && ot !== nt && !widened) out.push(`${path || "(root)"}: type changed from ${ot} to ${nt}`);
  if (o.enum && n.enum && o.enum.some((v) => !n.enum.some((w) => JSON.stringify(w) === JSON.stringify(v)))) {
    if (kind !== "output") out.push(`${path}: values that were accepted are no longer allowed`);
  }
  if (o.enum && n.enum && kind === "output" && n.enum.some((v) => !o.enum.some((w) => JSON.stringify(w) === JSON.stringify(v)))) out.push(`${path}: the answer can now be a value that was not promised`);
  if (kind !== "output" && !o.enum && n.enum) out.push(`${path}: now restricted to a fixed set of values`);
  if (kind !== "output") {
    for (const [k, tighter] of [["minimum", (a, b) => b > a], ["maximum", (a, b) => b < a], ["minLength", (a, b) => b > a], ["maxLength", (a, b) => b < a], ["minItems", (a, b) => b > a], ["maxItems", (a, b) => b < a]]) {
      if (n[k] !== undefined && (o[k] === undefined || tighter(o[k], n[k]))) out.push(`${path}: ${k} is stricter than before`);
    }
  }
  if (o.properties || n.properties) {
    const op = o.properties ?? {};
    const np = n.properties ?? {};
    const oreq = new Set(o.required ?? []);
    const nreq = new Set(n.required ?? []);
    for (const key of Object.keys(op)) {
      const here = path ? `${path}.${key}` : key;
      if (!(key in np)) {
        if (kind === "output") out.push(`${here}: removed from the answer`);
        continue;
      }
      walk(op[key], np[key], here, kind, out);
      if (kind === "output" && oreq.has(key) && !nreq.has(key)) out.push(`${here}: is no longer always present`);
      if (kind !== "output" && !oreq.has(key) && nreq.has(key) && !hasDefault(np[key])) out.push(`${here}: is now required`);
    }
    if (kind !== "output") {
      for (const key of Object.keys(np)) {
        if (key in op) continue;
        const here = path ? `${path}.${key}` : key;
        if (nreq.has(key) && !hasDefault(np[key])) out.push(`${here}: a new required field without a default`);
      }
    }
  }
  if (o.items && n.items) walk(o.items, n.items, `${path}[]`, kind, out);
}

/** Problems that make `next` incompatible with `prev` for one schema kind ("input" | "settings" | "output"). Empty = compatible. */
export function schemaCompat(prev, next, kind) {
  const out = [];
  walk(prev, next, "", kind, out);
  return out;
}

/** The schemas a release locks: the options, the resources, and each command's input and output (from the manifest). */
export function releaseSchemas(manifest) {
  return { options: manifest.options, resources: manifest.resources, commands: Object.fromEntries(manifest.commands.map((c) => [c.name, { input: c.inputSchema, output: c.outputSchema }])) };
}

export function compatProblems(prev, next) {
  const out = [];
  out.push(...schemaCompat(prev.options, next.options, "settings").map((p) => `options: ${p}`));
  out.push(...schemaCompat(prev.resources, next.resources, "settings").map((p) => `resources: ${p}`));
  for (const [name, p] of Object.entries(prev.commands ?? {})) {
    const n = next.commands?.[name];
    if (!n) {
      out.push(`command ${name}: removed`);
      continue;
    }
    out.push(...schemaCompat(p.input, n.input, "input").map((x) => `command ${name} input: ${x}`));
    out.push(...schemaCompat(p.output, n.output, "output").map((x) => `command ${name} output: ${x}`));
  }
  return out;
}

/** A stable hash of the three schemas, to see whether any of them changed. */
export function schemaHash(schemas) {
  const stable = (v) => (Array.isArray(v) ? `[${v.map(stable).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}` : JSON.stringify(v ?? null));
  return createHash("sha256").update(stable({ options: schemas.options, resources: schemas.resources, commands: schemas.commands })).digest("hex");
}

const parts = (v) => v.split(".").map(Number);
/** -1, 0, 1 for semver a ? b. */
export function compareVersions(a, b) {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}
export const majorOf = (v) => Number(v.split(".")[0]);

/**
 * The release-lock verdict for one agent: `releases` is the committed list (oldest first), `current` the version and schemas now. Returns problems and notes.
 * `requireReleased` (CI and the Docker build): the current version must have been released with `pnpm agent:release`.
 */
export function checkRelease({ releases, current, requireReleased = false, hasLegacyFor = () => false }) {
  const problems = [];
  const notes = [];
  const list = [...releases].sort((a, b) => compareVersions(a.version, b.version));
  const last = list.at(-1);
  const cur = { version: current.version, hash: schemaHash(current.schemas) };
  if (!last) {
    if (requireReleased) problems.push(`version ${cur.version} has not been released: run pnpm agent:release <id>`);
    else notes.push(`version ${cur.version} is not released yet`);
    return { problems, notes };
  }
  const cmp = compareVersions(cur.version, last.version);
  if (cmp < 0) {
    problems.push(`version ${cur.version} is lower than the released ${last.version}`);
    return { problems, notes };
  }
  if (cmp === 0) {
    if (schemaHash(last.schemas) !== cur.hash) problems.push(`the schemas changed but the version is still ${cur.version}: bump the version`);
    return { problems, notes };
  }
  // a newer version than the last release
  if (majorOf(cur.version) === majorOf(last.version)) {
    for (const p of compatProblems(last.schemas, current.schemas)) problems.push(`not compatible with ${last.version} (same major): ${p}`);
  } else {
    for (let m = majorOf(last.version); m < majorOf(cur.version); m++) {
      if (!hasLegacyFor(m)) problems.push(`a new major (${majorOf(cur.version)}): keep the code of major ${m} in legacy/${m}/agent.ts so instances pinned to ${m}.x keep running`);
    }
  }
  if (requireReleased) problems.push(`version ${cur.version} has not been released: run pnpm agent:release <id>`);
  else notes.push(`version ${cur.version} is newer than the last release ${last.version}`);
  return { problems, notes };
}
