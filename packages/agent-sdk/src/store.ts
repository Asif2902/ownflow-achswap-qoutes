import { LimitError } from "./errors.js";
import { STORE_LIMITS, storeValueBytes, type Json, type Op } from "./ops.js";

/**
 * `ctx.store` in memory, under the platform's rules (the same limits, the TTL, "the storage is full"): what the test harness and the command line use.
 * The platform keeps the real one in its database (agent-api gateway/agentStore.ts), with the same answers.
 */
export class MemoryStore {
  private readonly items = new Map<string, { value: Json; bytes: number; expiresAt: number | null }>();
  constructor(seed: Record<string, Json> = {}, private readonly now: () => number = Date.now) {
    for (const [k, v] of Object.entries(seed)) this.items.set(k, { value: v, bytes: storeValueBytes(v), expiresAt: null });
  }

  private live(key: string) {
    const hit = this.items.get(key);
    if (hit && hit.expiresAt !== null && hit.expiresAt <= this.now()) {
      this.items.delete(key);
      return undefined;
    }
    return hit;
  }

  /** Answers one store op; any other op is not its business (`handled: false`). */
  answer(op: Op): { handled: true; result: unknown } | { handled: false } {
    switch (op.op) {
      case "store.get":
        return { handled: true, result: this.live(op.key)?.value };
      case "store.set": {
        const bytes = storeValueBytes(op.value);
        const keys = this.keys().filter((k) => k !== op.key);
        const total = keys.reduce((n, k) => n + this.items.get(k)!.bytes, 0);
        if (keys.length + 1 > STORE_LIMITS.maxKeys || total + bytes > STORE_LIMITS.maxTotalBytes) throw new LimitError("the agent's storage is full");
        this.items.set(op.key, { value: structuredClone(op.value), bytes, expiresAt: op.ttlSeconds === undefined ? null : this.now() + op.ttlSeconds * 1000 });
        return { handled: true, result: null };
      }
      case "store.delete":
        this.items.delete(op.key);
        return { handled: true, result: null };
      case "store.list":
        return { handled: true, result: this.keys().filter((k) => !op.prefix || k.startsWith(op.prefix)).slice(0, op.limit ?? STORE_LIMITS.maxList) };
      default:
        return { handled: false };
    }
  }

  private keys(): string[] {
    return [...this.items.keys()].filter((k) => this.live(k)).sort();
  }

  /** What it holds now (live values only). */
  snapshot(): Record<string, Json> {
    return Object.fromEntries(this.keys().map((k) => [k, this.items.get(k)!.value]));
  }
}
