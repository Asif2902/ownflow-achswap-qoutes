import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mergeFixtures, type FixtureFile, type Fixtures } from "./fixtures.js";

/** Reads one fixture file (a missing file is an empty one). */
export function loadFixtureFile(path: string): FixtureFile {
  if (!existsSync(path)) return { version: 1, entries: {} };
  const f = JSON.parse(readFileSync(path, "utf8")) as FixtureFile;
  if (f.version !== 1 || typeof f.entries !== "object" || f.entries === null) throw new Error(`${path} is not a fixture file (version 1)`);
  return f;
}

/** Every `*.json` in a fixtures directory, merged (later files, in name order, win). */
export function loadFixtureDir(dir: string): Fixtures {
  if (!existsSync(dir)) return {};
  return mergeFixtures(...readdirSync(dir).filter((n) => n.endsWith(".json")).sort().map((n) => loadFixtureFile(join(dir, n)).entries));
}

/** Writes a fixture file with sorted keys (a stable diff), merging into what is already there. */
export function saveFixtureFile(path: string, entries: Fixtures, note?: string): void {
  const existing = loadFixtureFile(path);
  const merged = mergeFixtures(existing.entries, entries);
  const sorted = Object.fromEntries(Object.keys(merged).sort().map((k) => [k, merged[k]!]));
  mkdirSync(dirname(path), { recursive: true });
  const file: FixtureFile = { version: 1, ...(note ?? existing.note ? { note: note ?? existing.note } : {}), entries: sorted };
  writeFileSync(path, `${JSON.stringify(file, null, 1)}\n`);
}
