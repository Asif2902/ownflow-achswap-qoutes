// Static check of an agent's source: what it imports and which globals it touches. An agent is a pure function of (ctx, input): the only ways out are `ctx.*`,
// so anything that reaches the network, the file system, the environment or other code is refused here, before the agent can ever run. (This is the first
// line of defence for reviewed first-party agents, and the first check an uploaded agent will pass through; the sandbox is the second.)
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { allowedImport } from "./deps.mjs";

/** Globals an agent may not touch. A name the file declares itself (a local `fetch`, a parameter called `process`) is not the global and is allowed. */
const BANNED_GLOBALS = new Set(["process", "eval", "Function", "WebSocket", "XMLHttpRequest", "EventSource", "globalThis", "global", "fetch", "require", "module", "__dirname", "__filename", "importScripts", "Worker", "SharedArrayBuffer", "Atomics"]);

function localNames(sf) {
  const names = new Set();
  const visit = (n) => {
    if ((ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n)) && ts.isIdentifier(n.name)) names.add(n.name.text);
    if ((ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) && n.name) names.add(n.name.text);
    if (ts.isImportSpecifier(n)) names.add(n.name.text);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return names;
}

/** What a source text imports and the problems in it. `imports` are the specifiers as written. */
export function scanSource(text, fileName = "agent.ts") {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const imports = [];
  const problems = [];
  const at = (n) => `${fileName}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
  const declared = localNames(sf);

  const visit = (n) => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) imports.push(n.moduleSpecifier.text);
    if (ts.isImportEqualsDeclaration(n)) problems.push(`${at(n)}: "import x = require()" is not allowed`);
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) problems.push(`${at(n)}: dynamic import() is not allowed`);
    if (ts.isIdentifier(n) && BANNED_GLOBALS.has(n.text) && !declared.has(n.text)) {
      const p = n.parent;
      const isMemberName = (ts.isPropertyAccessExpression(p) && p.name === n) || (ts.isPropertyAssignment(p) && p.name === n) || (ts.isMethodDeclaration(p) && p.name === n) || (ts.isPropertySignature(p) && p.name === n) || ts.isTypeReferenceNode(p) || ts.isQualifiedName(p) || (ts.isShorthandPropertyAssignment(p) && false);
      if (!isMemberName) problems.push(`${at(n)}: "${n.text}" is not allowed in an agent (reach the outside only through ctx)`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { imports, problems };
}

function withExtensions(base) {
  // an import written as "./x.js" is the file x.ts
  const noJs = base.replace(/\.js$/, "");
  return [`${noJs}.ts`, join(noJs, "index.ts"), base];
}

function resolveRelative(fromFile, spec) {
  const base = resolve(dirname(fromFile), spec);
  return withExtensions(base).find((p) => existsSync(p) && statSync(p).isFile());
}

const inside = (root, file) => {
  const r = relative(root, file);
  return r !== "" && !r.startsWith("..") && !r.includes(`..${sep}`);
};

function listTs(dir, skip = new Set(["test", "node_modules", "dist"])) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (!skip.has(name)) out.push(...listTs(p, skip));
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

/**
 * Scans every source file of an agent folder (not its tests) and, through relative imports, the shared first-party helpers in `libRoot` it uses.
 * Returns the problems, with file and line. A relative import must stay inside the agent folder or `libRoot`. A bare import must be one the platform
 * gives (@ownflow/agent-sdk, zod, viem) or a library of the agent's own package.json (`deps`, from deps.mjs readAgentDeps); never a Node.js module.
 */
export function scanAgentTree(agentDir, libRoot, deps = {}) {
  const problems = [];
  const seen = new Set();
  const queue = listTs(agentDir).filter((f) => !f.includes(`${sep}legacy${sep}`) || true);
  const label = (f) => relative(dirname(agentDir), f).split(sep).join("/");
  while (queue.length > 0) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    const { imports, problems: found } = scanSource(readFileSync(file, "utf8"), label(file));
    problems.push(...found);
    for (const spec of imports) {
      if (spec.startsWith(".")) {
        const target = resolveRelative(file, spec);
        if (!target) {
          problems.push(`${label(file)}: cannot resolve the import "${spec}"`);
          continue;
        }
        if (!(inside(agentDir, target) || (libRoot && inside(libRoot, target)))) problems.push(`${label(file)}: the import "${spec}" leaves the agent folder (only _lib/ is shared)`);
        else queue.push(target);
      } else if (!allowedImport(spec, deps)) {
        problems.push(`${label(file)}: the import "${spec}" is not allowed (agents may import @ownflow/agent-sdk, zod, viem, their own files and the libraries of their package.json: pnpm agent:add <id> <library>; never a Node.js module)`);
      }
    }
  }
  return problems;
}
