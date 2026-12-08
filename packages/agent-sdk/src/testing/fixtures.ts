import type { Backend, Json, Op } from "../ops.js";
import { MemoryStore } from "../store.js";
import type { SecretGuard } from "../secrets.js";

/**
 * Recorded responses for agent tests. A fixture entry is the answer (or the error) the world gave to ONE request, keyed by what was asked, so a test replays the
 * agent against real data without a network. `pnpm agent:record` writes them from a live run; nobody types them by hand.
 */
export interface FixtureEntry {
  result?: Json;
  error?: string;
}
export type Fixtures = Record<string, FixtureEntry>;
export interface FixtureFile {
  version: 1;
  /** What this file was recorded from, for the humans reading it. */
  note?: string;
  entries: Fixtures;
}

export class MissingFixtureError extends Error {
  constructor(readonly key: string) {
    super(`no fixture for ${key.length > 300 ? `${key.slice(0, 300)}...` : key}\n  run \`pnpm agent:record <id> '<input json>'\` to record it from a live run`);
    this.name = "MissingFixtureError";
  }
}

/** JSON with sorted keys and lower-cased hex strings, so the same request always has the same key (addresses and calldata differ only in case). */
export function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stable(o[k])}`).join(",")}}`;
  }
  if (typeof v === "string") return JSON.stringify(/^0x[0-9a-fA-F]*$/.test(v) ? v.toLowerCase() : v);
  return JSON.stringify(v ?? null);
}

/** The fixture key of an op, or undefined for the ops that are answered in memory (cache, store, log). */
export function keyOf(op: Op): string | undefined {
  switch (op.op) {
    case "rpc.request":
      return `rpc:${op.chainId}:${op.method}:${stable(op.params)}`;
    case "fetch":
      // a plain GET keeps its old key (recorded fixtures stay valid); a POST is told apart by its body. Header VALUES never go into a key: they may be keys
      if ((op.method ?? "GET") === "GET" && op.body === undefined) return `fetch:${op.url}`;
      return `fetch:${op.method}:${op.url}:${stable({ contentType: op.contentType ?? null, body: op.body ?? null })}`;
    case "llm.complete":
      return `llm:${stable({ system: op.system ?? null, user: op.user, maxOutputTokens: op.maxOutputTokens ?? null })}`;
    default:
      return undefined;
  }
}

export interface MemoryBackend extends Backend {
  /** Every op the agent sent, in order. */
  readonly ops: Op[];
  readonly logs: { level: string; message: string; data?: Json }[];
  /** Requests that had no fixture (the agent may have swallowed the error: the harness reports them anyway). */
  readonly misses: string[];
  /** `ctx.store`, in memory under the platform's rules. */
  readonly store: MemoryStore;
}

/** A backend that answers rpc, fetch and llm ONLY from recorded fixtures (a miss fails the test), and keeps the cache and the log in memory. */
export function fixtureBackend(fixtures: Fixtures, guard?: SecretGuard, store = new MemoryStore()): MemoryBackend {
  const ops: Op[] = [];
  const logs: MemoryBackend["logs"] = [];
  const cache = new Map<string, Json>();
  const misses: string[] = [];
  return {
    ops,
    logs,
    misses,
    store,
    async call(op) {
      ops.push(op);
      const stored = store.answer(op);
      if (stored.handled) return stored.result;
      if (op.op === "cache.get") return cache.get(op.key);
      if (op.op === "cache.set") {
        cache.set(op.key, op.value);
        return null;
      }
      if (op.op === "log") {
        logs.push({ level: op.level, message: op.message, ...(op.data === undefined ? {} : { data: op.data }) });
        return null;
      }
      // a key never holds a secret's value: the recording and the test agree on [secret:name] whatever the values were
      const key = guard ? guard.redact(keyOf(op)!) : keyOf(op)!;
      const hit = fixtures[key];
      if (!hit) {
        misses.push(key);
        throw new MissingFixtureError(key);
      }
      if (hit.error !== undefined) throw new Error(hit.error);
      return hit.result;
    },
  };
}

export interface RecordingBackend extends Backend {
  readonly entries: Fixtures;
}

/** Wraps a LIVE backend and remembers every rpc, fetch and llm answer (and error), to be written as fixtures. */
export function recordingBackend(live: Backend, guard?: SecretGuard): RecordingBackend {
  const entries: Fixtures = {};
  return {
    entries,
    async call(op, signal) {
      const raw = keyOf(op);
      if (!raw) return live.call(op, signal);
      // what is written to disk never holds a secret: not in the key (a POST body), not in the answer (an API that echoes the key)
      const key = guard ? guard.redact(raw) : raw;
      try {
        const result = (await live.call(op, signal)) as Json;
        entries[key] = { result: result === undefined ? null : guard ? guard.redactJson(result) : result };
        return result;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        entries[key] = { error: (guard ? guard.redact(msg) : msg).slice(0, 300) };
        throw e;
      }
    },
  };
}

export const mergeFixtures = (...parts: Fixtures[]): Fixtures => Object.assign({}, ...parts);
