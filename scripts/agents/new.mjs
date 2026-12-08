// pnpm agent:new <id> [--name "Display Name"]   scaffold agents/<id>/ from agents/_template
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AGENTS_ROOT } from "../lib/agents/core.mjs";

const args = process.argv.slice(2);
const id = args.find((a) => !a.startsWith("--"));
const nameArg = args.includes("--name") ? args[args.indexOf("--name") + 1] : undefined;

if (!id || !/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(id) || id.length < 3 || id.length > 40) {
  console.error('usage: pnpm agent:new <id> [--name "Display Name"]\n  the id is kebab-case, 3 to 40 characters (it is also the folder name)');
  process.exit(2);
}
const target = join(AGENTS_ROOT, id);
if (existsSync(target)) {
  console.error(`agents/${id} already exists`);
  process.exit(1);
}
const name = nameArg ?? id.split("-").map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
const flagName = `FEATURE_AGENT_${id.toUpperCase().replace(/-/g, "_")}`;

const template = join(AGENTS_ROOT, "_template");
const written = [];
(function copy(from, to) {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from)) {
    const src = join(from, entry);
    if (statSync(src).isDirectory()) {
      copy(src, join(to, entry));
      continue;
    }
    const out = join(to, entry.replace(/\.tpl$/, ""));
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, readFileSync(src, "utf8").replaceAll("__ID__", id).replaceAll("__NAME__", name).replaceAll("__FLAG__", flagName));
    written.push(out);
  }
})(template, target);

console.log(`created agents/${id}/  (${written.length} files)`);
console.log(`next:\n  1. edit agents/${id}/agent.ts and README.md\n  2. pnpm agent:test ${id}\n  3. pnpm agent:validate ${id}\n  4. pnpm agent:run ${id} '{"text":"hello world"}'\n  5. submit it: see the README`);
