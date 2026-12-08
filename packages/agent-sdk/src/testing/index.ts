import type { AgentDefinition } from "../defineAgent.js";
import type { CallLimits, Json } from "../ops.js";
import { executeAgent, type RunOutcome, type SettingsInput } from "../run.js";
import { createSecretGuard } from "../secrets.js";
import { MemoryStore } from "../store.js";
import { fixtureBackend, type Fixtures, type MemoryBackend } from "./fixtures.js";
import { loadFixtureDir } from "./files.js";

export { fixtureBackend, keyOf, mergeFixtures, MissingFixtureError, recordingBackend, stable } from "./fixtures.js";
export type { FixtureEntry, FixtureFile, Fixtures, MemoryBackend, RecordingBackend } from "./fixtures.js";
export { loadFixtureDir, loadFixtureFile, saveFixtureFile } from "./files.js";

export interface RunAgentOptions {
  /** Recorded responses, or the path of a fixtures directory. */
  fixtures: Fixtures | string;
  /** The command to run (default: the agent's only command). */
  command?: string;
  /** The agent's own settings: its options and its resources. */
  settings?: SettingsInput;
  now?: () => Date;
  limits?: Partial<CallLimits>;
  /** Values for the agent's secrets. By default every declared secret is "test-secret-<name>": a test never needs a real key. */
  secrets?: Record<string, string>;
  /** What `ctx.store` holds when the run starts (empty by default). The run's end state comes back as `store`. */
  store?: Record<string, Json>;
}

/** The stand-in values a test runs with: never a real key. */
export const testSecrets = (agent: AgentDefinition): Record<string, string> => Object.fromEntries((agent.secrets ?? []).map((x) => [x.name, `test-secret-${x.name}`]));

/**
 * Runs an agent exactly as the platform does (`executeAgent`: settings, input, check, deadline, output schema, wording scan, stamp) against RECORDED responses.
 * No network: a request with no fixture fails the test. Returns the outcome plus every op the agent sent and what it logged.
 */
export async function runAgent(agent: AgentDefinition, input: unknown, opts: RunAgentOptions): Promise<RunOutcome & { ops: MemoryBackend["ops"]; logs: MemoryBackend["logs"]; misses: string[]; store: Record<string, Json> }> {
  const secrets = opts.secrets ?? testSecrets(agent);
  const backend = fixtureBackend(typeof opts.fixtures === "string" ? loadFixtureDir(opts.fixtures) : opts.fixtures, createSecretGuard(secrets, agent.secrets ?? []), new MemoryStore(opts.store, () => (opts.now?.() ?? new Date()).getTime()));
  const outcome = await executeAgent(agent, input, { command: opts.command, settings: opts.settings, backend, now: opts.now, limits: opts.limits, secrets });
  // a request with no fixture is named in the failure, whatever the agent did with the error
  const named = !outcome.ok && backend.misses.length > 0 ? { ...outcome, reason: `MISSING FIXTURE: ${backend.misses[0]!.slice(0, 300)} (${outcome.reason.slice(0, 120)})` } : outcome;
  return { ...named, ops: backend.ops, logs: backend.logs, misses: backend.misses, store: backend.store.snapshot() };
}
