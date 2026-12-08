// The automatic part of reviewing a submitted agent (`pnpm agent:review`): it reads the code (never runs it), the manifest the review container made, and the
// libraries' audit, and marks what a person must look at. A "read" flag stops the review until the reviewer accepts it with the token of exactly this code;
// a "note" is only shown. What was accepted in the last review stays accepted while its line is unchanged (the key is the line's text, not its number).
// The sandbox is the wall; this decides where a person's eyes go.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";

export const REVIEW_FILE = "review.json";
export const REPORT_FILE = "review.md";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
/** Minified code: a very long line, or a long one with almost no spaces. Readable code may be wide. */
const minified = (l) => l.length > 1_500 || (l.length > 300 && (l.match(/\s/g)?.length ?? 0) / l.length < 0.08);
const BLOB = /^[A-Za-z0-9+/=_-]{100,}$/;
const PROTO_NAMES = new Set(["constructor", "__proto__", "prototype"]);
const HIDING_GLOBALS = new Set(["Reflect", "Proxy", "atob", "btoa"]);
const HIDING_MEMBERS = new Set(["fromCharCode", "charCodeAt", "codePointAt", "fromCodePoint", "setPrototypeOf", "getPrototypeOf", "defineProperty", "defineProperties", "__defineGetter__", "__defineSetter__", "__lookupGetter__"]);
/** Where a secret may go without a person looking: a fetch (its url or headers) or a signer. */
const SECRET_SINKS = new Set(["fetch", "privateKeyToAccount"]);
const COPYLEFT = /\b(A?GPL|LGPL|MPL|EPL|EUPL|CDDL|OSL|SSPL|CC-BY-SA)\b/i;

const flag = (rule, level, file, line, text, message) => ({ rule, level, file, line, text: String(text).trim().slice(0, 200), message });
/** What makes a flag the same one in the next version: its rule, its file and the text of its line. */
export const flagKey = (f) => `${f.rule}|${f.file}|${f.text}`;

function isGlobal(sf, id) {
  // a name the file declares itself (a parameter, a variable, an import) is not the global
  let declared = false;
  const visit = (n) => {
    if (declared) return;
    if ((ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n) || ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n) || ts.isImportSpecifier(n)) && n.name && ts.isIdentifier(n.name) && n.name.text === id) declared = true;
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return !declared;
}

const isStringy = (n) => ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n);
/** A property name assembled at run time from text: `x["con" + "structor"]`, `x[\`${a}b\`]`, `x[parts.join("")]`. */
function builtName(arg) {
  if (ts.isTemplateExpression(arg)) return true;
  if (ts.isBinaryExpression(arg) && arg.operatorToken.kind === ts.SyntaxKind.PlusToken) return isStringy(arg.left) || isStringy(arg.right) || builtName(arg.left) || builtName(arg.right);
  if (ts.isCallExpression(arg) && ts.isPropertyAccessExpression(arg.expression)) return ["join", "concat", "fromCharCode", "replace", "reverse", "toString"].includes(arg.expression.name.text);
  if (ts.isParenthesizedExpression(arg)) return builtName(arg.expression);
  return false;
}

/** `ctx.secrets.x`, `ctx.secrets["x"]`, `secrets.x` (from `const { secrets } = ctx`). */
const isSecretAccess = (n) =>
  (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) &&
  ((ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "secrets") || (ts.isIdentifier(n.expression) && n.expression.text === "secrets"));

function calleeName(call) {
  const e = call.expression;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  return "";
}

/**
 * Is this use of a secret one a person need not read? Walking up from it, only a template, a check (`!x`, `x === undefined`, `if (x)`), the value of a header,
 * or an argument of ctx.fetch / privateKeyToAccount may hold it. Anything else (a method of it, another call, a variable built from it) is flagged.
 */
function secretUseIsPlain(n) {
  let cur = n;
  for (let depth = 0; depth < 12; depth++) {
    const p = cur.parent;
    if (!p) return false;
    if (ts.isTemplateSpan(p) || ts.isTemplateExpression(p) || ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p)) {
      cur = p;
      continue;
    }
    if (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) return true;
    if (ts.isBinaryExpression(p) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(p.operatorToken.kind)) return true;
    if ((ts.isIfStatement(p) || ts.isConditionalExpression(p)) && p.expression === cur) return true;
    if (ts.isBinaryExpression(p) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(p.operatorToken.kind)) {
      cur = p;
      continue;
    }
    if (ts.isPropertyAssignment(p) && p.initializer === cur) {
      // { authorization: `Bearer ${key}` } inside headers: { ... }
      const obj = p.parent;
      const holder = obj?.parent;
      return Boolean(holder && ts.isPropertyAssignment(holder) && holder.name && ts.isIdentifier(holder.name) && holder.name.text === "headers");
    }
    if (ts.isCallExpression(p) && p.arguments.includes(cur)) return SECRET_SINKS.has(calleeName(p));
    return false;
  }
  return false;
}

/** The flags of one source file: hidden code, unbounded loops, work at import, how secrets are used, and the hosts it names. */
export function inspectSource(text, file) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const lines = text.split(/\r?\n/);
  const out = [];
  const urls = [];
  const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const add = (rule, level, n, message) => {
    const line = lineOf(n);
    out.push(flag(rule, level, file, line, lines[line - 1] ?? "", message));
  };
  const globals = new Map();
  const global = (id) => {
    if (!globals.has(id)) globals.set(id, isGlobal(sf, id));
    return globals.get(id);
  };

  // names that hold a secret: const key = ctx.secrets.apiKey; const { apiKey } = ctx.secrets
  const aliases = new Set();
  const collect = (n) => {
    if (ts.isVariableDeclaration(n) && n.initializer) {
      if (ts.isIdentifier(n.name) && isSecretAccess(n.initializer)) aliases.add(n.name.text);
      if (ts.isObjectBindingPattern(n.name) && ts.isPropertyAccessExpression(n.initializer) && n.initializer.name.text === "secrets")
        for (const el of n.name.elements) if (ts.isIdentifier(el.name)) aliases.add(el.name.text);
    }
    ts.forEachChild(n, collect);
  };
  collect(sf);

  const visit = (n) => {
    if (ts.isElementAccessExpression(n)) {
      const arg = n.argumentExpression;
      if ((ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) && PROTO_NAMES.has(arg.text)) add("obfuscation", "read", n, `reaches "${arg.text}"`);
      else if (builtName(arg)) add("obfuscation", "read", n, "a property name assembled from text");
    }
    if (ts.isPropertyAccessExpression(n)) {
      if (PROTO_NAMES.has(n.name.text)) add("obfuscation", "read", n, `reaches "${n.name.text}"`);
      if (HIDING_MEMBERS.has(n.name.text)) add("obfuscation", "read", n, `uses ${n.name.text}`);
    }
    if (ts.isIdentifier(n) && HIDING_GLOBALS.has(n.text) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n) && global(n.text)) add("obfuscation", "read", n, `uses ${n.text}`);
    if (n.kind === ts.SyntaxKind.WithStatement) add("obfuscation", "read", n, "a with statement");
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      const raw = n.getText(sf);
      if (/\\x[0-9a-fA-F]{2}|\\u[0-9a-fA-F{]/.test(raw)) add("obfuscation", "read", n, "text written as escape codes");
      if (BLOB.test(n.text)) add("obfuscation", "read", n, "a long encoded text (base64 or hex)");
    }
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n)) {
      const m = /^(?:https?|wss?):\/\/([^/?#:]+)/i.exec(n.text);
      if (m) urls.push({ file, line: lineOf(n), host: m[1].toLowerCase(), text: lines[lineOf(n) - 1] ?? "" });
    }
    if ((ts.isWhileStatement(n) || ts.isDoStatement(n)) && (n.expression.kind === ts.SyntaxKind.TrueKeyword || (ts.isNumericLiteral(n.expression) && Number(n.expression.text) !== 0))) add("unbounded-loop", "read", n, "a loop with no end condition");
    if (ts.isForStatement(n) && !n.condition) add("unbounded-loop", "read", n, "a for loop with no end condition");
    const secretUse = isSecretAccess(n) || (ts.isIdentifier(n) && aliases.has(n.text) && !ts.isVariableDeclaration(n.parent) && !ts.isBindingElement(n.parent) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n));
    if (secretUse && !(isSecretAccess(n.parent) && n.parent.expression === n) && !(ts.isVariableDeclaration(n.parent) && n.parent.initializer === n && ts.isIdentifier(n.parent.name))) {
      if (!secretUseIsPlain(n)) add("secret-use", "read", n, "a secret used outside a fetch's url or headers or a signer: check that it only goes where it should, unchanged");
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);

  // what runs when the file is imported
  for (const st of sf.statements) {
    if (ts.isExpressionStatement(st)) add("top-level-effect", "read", st, "runs when the file is imported");
    if (ts.isVariableStatement(st) && !(st.declarationList.flags & ts.NodeFlags.Const)) add("top-level-state", "note", st, "module state (each run is a new process, so it does not outlive a run)");
    const awaits = (n) => {
      if (ts.isFunctionLike(n)) return;
      if (ts.isAwaitExpression(n)) add("top-level-effect", "read", n, "an await when the file is imported");
      ts.forEachChild(n, awaits);
    };
    awaits(st);
  }
  lines.forEach((l, i) => {
    if (minified(l)) out.push(flag("obfuscation", "read", file, i + 1, l, `a line of ${l.length} characters (minified code?)`));
  });
  return { flags: dedupe(out), urls };
}

function dedupe(flags) {
  const seen = new Set();
  return flags.filter((f) => {
    const k = `${flagKey(f)}|${f.line}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function walk(dir, skip) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (!skip.has(name)) out.push(...walk(p, skip));
    } else out.push(p);
  }
  return out;
}
const rel = (dir, p) => relative(dir, p).split(sep).join("/");

/** The files a review covers and their hashes (everything but what the platform writes: the sandbox, the release record, the binding). */
export function reviewedFiles(dir) {
  const files = {};
  for (const p of walk(dir, new Set(["node_modules", "dist", "sandbox"]))) {
    const name = rel(dir, p);
    if (["releases.json", "submission.json", "manifest.json"].includes(name)) continue;
    files[name] = sha256(readFileSync(p));
  }
  return files;
}

/** Every source file the agent runs (agent.ts and lib/), inspected; the tests only for their size. */
export function inspectFolder(dir) {
  const flags = [];
  const urls = [];
  let testBytes = 0;
  for (const p of walk(dir, new Set(["node_modules", "dist", "sandbox"]))) {
    const name = rel(dir, p);
    if (name.startsWith("test/")) {
      testBytes += statSync(p).size;
      continue;
    }
    if (!/\.(ts|mts|js|mjs)$/.test(name)) continue;
    const r = inspectSource(readFileSync(p, "utf8"), name);
    flags.push(...r.flags);
    urls.push(...r.urls);
  }
  if (testBytes > 0) flags.push(flag("tests", "note", "test/", 0, `${Math.round(testBytes / 1000)} KB`, `tests and fixtures: ${Math.round(testBytes / 1000)} KB (they run only in the review container)`));
  return { flags, urls };
}

const covers = (allowed, host) => allowed.some((a) => host === a || host.endsWith(`.${a}`));

/** What the manifest (made in the review container from the real definition) asks for. */
export function manifestFlags(manifest, urls = []) {
  const out = [];
  const p = manifest?.permissions ?? {};
  const fetch = p.fetch;
  if (fetch === "any-public") out.push(flag("any-public", "read", "agent.ts", 0, 'fetch: "any-public"', "fetches any public page: confirm the agent's input is a page the caller chooses, and that it needs nothing else"));
  else if (Array.isArray(fetch) && fetch.length > 0) out.push(flag("hosts", "note", "agent.ts", 0, `fetch: ${fetch.join(", ")}`, `reaches ${fetch.join(", ")}`));
  if (Array.isArray(p.rpc) && p.rpc.length > 0) out.push(flag("rpc", "note", "agent.ts", 0, `rpc: ${p.rpc.join(", ")}`, `reads chain ${p.rpc.join(", ")} (read only)`));
  if (p.llm) out.push(flag("llm", "note", "agent.ts", 0, "llm", "uses a model (the owner's choice; the platform filters the answer)"));
  if (p.store) out.push(flag("store", "note", "agent.ts", 0, "store", "keeps data between calls, shared by every caller: it must be the agent's own working data, never a caller's personal data"));
  for (const s of manifest?.secrets ?? []) {
    if (s.kind === "privateKey") out.push(flag("private-key", "read", "agent.ts", 0, `secret ${s.name}: privateKey`, `"${s.name}" is a private key: read every line that touches it`));
    if ((s.hosts ?? []).length > 0) out.push(flag("secret-host", "read", "agent.ts", 0, `secret ${s.name} -> ${s.hosts.join(", ")}`, `"${s.name}" is sent to ${s.hosts.join(", ")}: confirm each host belongs to the service the key is for (never the author's own server)`));
  }
  if (Array.isArray(fetch)) {
    const seen = new Set();
    for (const u of urls) {
      if (covers(fetch, u.host) || seen.has(u.host)) continue;
      seen.add(u.host);
      out.push(flag("undeclared-host", "note", u.file, u.line, u.text, `names ${u.host}, which permissions.fetch does not list (a request there fails)`));
    }
  }
  return out;
}

/** Step A's record: `{ vulnerabilities: { name: { severity } }, packages: [{ name, version, license, installScript }] }`. */
export function libraryFlags(libs) {
  if (!libs) return [];
  const out = [];
  for (const pkg of libs.packages ?? []) {
    const id = `${pkg.name}@${pkg.version}`;
    out.push(flag("library", "note", "package-lock.json", 0, `${id} ${pkg.license}`, `${id}, license ${pkg.license}`));
    if (!pkg.license || pkg.license === "UNKNOWN") out.push(flag("lib-risk", "read", "package-lock.json", 0, `${id} license UNKNOWN`, `${id} states no license`));
    else if (COPYLEFT.test(pkg.license)) out.push(flag("lib-risk", "read", "package-lock.json", 0, `${id} license ${pkg.license}`, `${id} has a copyleft license (${pkg.license}): a question for the author`));
    if (pkg.installScript) out.push(flag("lib-risk", "read", "package-lock.json", 0, `${id} install script`, `${id} has an install script (never run): the agent must work without it`));
  }
  for (const [name, v] of Object.entries(libs.vulnerabilities ?? {}))
    if (["high", "critical"].includes(v?.severity)) out.push(flag("lib-risk", "read", "package-lock.json", 0, `${name} ${v.severity}`, `${name}: a known ${v.severity} vulnerability (npm audit)`));
  return out;
}

export function readReview(dir) {
  const f = join(dir, "sandbox", REVIEW_FILE);
  if (!existsSync(f)) return null;
  try {
    return JSON.parse(readFileSync(f, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Writes sandbox/review.json: this source and this bundle passed (the build refuses a bundle without it, core.mjs sandboxEntry). `accepted` are the keys of
 * every "read" flag a person has seen; the next review lowers them to notes while their lines stay the same.
 */
export function recordReview(dir, { commit, accepted = [], token = null, now = new Date() }) {
  const sandbox = join(dir, "sandbox");
  const manifest = JSON.parse(readFileSync(join(sandbox, "manifest.json"), "utf8"));
  const bundle = JSON.parse(readFileSync(join(sandbox, "bundle.json"), "utf8"));
  const review = { version: manifest.version, reviewedAt: now.toISOString(), commit, contentHash: manifest.contentHash, bundleSha256: bundle.sha256, files: reviewedFiles(dir), accepted: [...new Set(accepted)].sort(), token };
  writeFileSync(join(sandbox, REVIEW_FILE), `${JSON.stringify(review, null, 2)}
`);
  return review;
}

/**
 * Lowers to a note every "read" flag the last review accepted (same rule, file and line text). `changed` are the files that differ from the last review
 * (all of them for a first review).
 */
export function againstPrevious(flags, previous, files) {
  const accepted = new Set(previous?.accepted ?? []);
  const changed = Object.keys(files).filter((f) => previous?.files?.[f] !== files[f]);
  const removed = Object.keys(previous?.files ?? {}).filter((f) => !(f in files));
  const out = flags.map((f) => (f.level === "read" && accepted.has(flagKey(f)) ? { ...f, level: "note", message: `${f.message} (accepted in ${previous.version ?? "the last review"})` } : f));
  return { flags: out, changed, removed };
}

/** The reviewer's token: this code, this bundle and these open flags. Any change makes a new one. */
export function reviewToken({ contentHash, bundleSha256, pending }) {
  return sha256([contentHash, bundleSha256, ...pending.map(flagKey).sort()].join("\n")).slice(0, 12);
}

/** `acceptLine`: how the reviewer accepts with the token (default: the CLI's command). */
export function renderReport({ id, version, commit, flags, changed, removed, token, previous, acceptLine = `Read the lines above, then: pnpm agent:review ${id} --accept ${token}` }) {
  const read = flags.filter((f) => f.level === "read");
  const notes = flags.filter((f) => f.level === "note");
  const where = (f) => (f.line > 0 ? `${f.file}:${f.line}` : f.file);
  const out = [`# Review of ${id} ${version ?? ""}`.trim(), "", `Commit: ${commit ?? "unknown"}`, previous ? `Last review: ${previous.version ?? "?"} (${previous.reviewedAt ?? "?"})` : "First review.", ""];
  out.push(`## To read (${read.length})`, "");
  if (read.length === 0) out.push("Nothing: the automatic checks found nothing a person must look at.");
  for (const f of read) out.push(`- **${f.rule}** ${where(f)}: ${f.message}`, ...(f.text && f.line > 0 ? [`  \`${f.text.replaceAll("`", "'")}\``] : []));
  out.push("", `## Changed since the last review (${changed.length}${removed.length ? `, ${removed.length} removed` : ""})`, "");
  for (const f of changed) out.push(`- ${f}`);
  for (const f of removed) out.push(`- ${f} (removed)`);
  out.push("", `## Notes (${notes.length})`, "");
  for (const f of notes) out.push(`- ${f.rule} ${where(f)}: ${f.message}`);
  if (read.length > 0 && token && acceptLine) out.push("", acceptLine);
  return `${out.join("\n")}\n`;
}
