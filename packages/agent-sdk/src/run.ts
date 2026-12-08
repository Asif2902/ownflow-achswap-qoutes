import { createContext } from "./context.js";
import { createSecretGuard, guardBackend, type SecretGuard } from "./secrets.js";
import type { AgentDefinition, CommandSpec } from "./defineAgent.js";
import { AgentFailure, findSdkError, LimitError, PermissionError, TimeoutError } from "./errors.js";
import type { Backend, CallLimits, LlmResult, Op } from "./ops.js";
import { MAX_RESOURCES_BYTES } from "./settings.js";
import { scanOutput } from "./wording.js";

/**
 * The run pipeline, in ONE place: the platform's host, the test harness and the CLI all call `executeAgent`, so what a test proves is what production does.
 *
 *   command -> options + resources (zod, size cap) -> input (zod) -> check (before payment) -> run with a deadline -> output (zod) -> wording scan (rule 8) -> stamp sources + asOf
 *
 * Nothing here is optional for an agent: it cannot skip the output check, the wording scan or the deadline. A failed run is a failed run: the platform charges nobody.
 */
export type FailKind = "unknown-command" | "invalid-settings" | "invalid-input" | "refused" | "permission" | "limit" | "timeout" | "failure" | "bad-output" | "wording" | "error";

export interface RunUsage {
  rpc: number;
  /** How many of the `rpc` calls were eth_getLogs (the platform bills them at their own rate). */
  logs: number;
  fetch: number;
  /** Writes to `ctx.store` (set and delete): the platform bills each one. */
  storeWrites: number;
  llm: number;
  inputTokens: number;
  outputTokens: number;
  droppedSentences: number;
  model: string | null;
  latencyMs: number;
}

export type RunOutcome =
  | { ok: true; command: string; output: Record<string, unknown>; asOf: string; usage: RunUsage }
  | { ok: false; kind: FailKind; reason: string; /** A sentence that is safe to show the agent's owner. */ publicReason?: string; usage: RunUsage };

/** The owner's settings of an instance that the agent itself sees: its own options and its resources (the platform's groups never reach it). */
export interface SettingsInput {
  options?: unknown;
  resources?: unknown;
}

export type Prepared = { ok: true; command: CommandSpec; options: unknown; resources: unknown; input: unknown } | { ok: false; kind: "unknown-command" | "invalid-settings" | "invalid-input" | "refused"; reason: string };

const issue = (e: { issues: { path: (string | number)[]; message: string }[] }) => {
  const i = e.issues[0];
  return i ? (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message) : "invalid";
};

/** Which command a call means: the one named, or the agent's only command. */
export function resolveCommand(agent: AgentDefinition, name: string | undefined): CommandSpec | { error: string } {
  const key = name ?? agent.defaultCommand ?? undefined;
  if (!key) return { error: `this agent has several commands: choose one of ${Object.keys(agent.commands).join(", ")}` };
  const c = agent.commands[key];
  return c ?? { error: `there is no command "${key}" (this agent has: ${Object.keys(agent.commands).join(", ")})` };
}

/** The checks that need no I/O and run BEFORE anyone is asked to pay: the command, the settings, the input, and the agent's own `check`. */
export function prepareCall(agent: AgentDefinition, command: string | undefined, rawInput: unknown, rawSettings: SettingsInput | undefined): Prepared {
  const spec = resolveCommand(agent, command);
  if ("error" in spec) return { ok: false, kind: "unknown-command", reason: spec.error };
  const options = agent.options.safeParse(rawSettings?.options ?? {});
  if (!options.success) return { ok: false, kind: "invalid-settings", reason: `options: ${issue(options.error)}` };
  const resources = agent.resources.safeParse(rawSettings?.resources ?? {});
  if (!resources.success) return { ok: false, kind: "invalid-settings", reason: `resources: ${issue(resources.error)}` };
  if (JSON.stringify(resources.data).length > MAX_RESOURCES_BYTES) return { ok: false, kind: "invalid-settings", reason: `resources: more than ${MAX_RESOURCES_BYTES / 1024} KB in total` };
  const input = spec.input.safeParse(rawInput ?? {});
  if (!input.success) return { ok: false, kind: "invalid-input", reason: issue(input.error) };
  const refused = agent.check?.(spec.name, input.data, { options: options.data, resources: resources.data });
  if (refused) return { ok: false, kind: "refused", reason: refused };
  return { ok: true, command: spec, options: options.data, resources: resources.data, input: input.data };
}

export interface ExecuteOptions {
  /** The command to run (default: the agent's only command). */
  command?: string;
  settings?: SettingsInput;
  backend: Backend;
  now?: () => Date;
  limits?: Partial<CallLimits>;
  /** The owner's values for the agent's declared secrets. A required one that is missing fails the run before it starts. */
  secrets?: Readonly<Record<string, string | undefined>>;
}

/** Counts what a run did by wrapping the backend (so the platform can bill and log it, and tests can assert on it). */
function counting(inner: Backend, usage: RunUsage): Backend {
  return {
    async call(op: Op, signal?: AbortSignal) {
      if (op.op === "rpc.request") {
        usage.rpc++;
        if (op.method === "eth_getLogs") usage.logs++;
      }
      else if (op.op === "fetch") usage.fetch++;
      const result = await inner.call(op, signal);
      if (op.op === "store.set" || op.op === "store.delete") usage.storeWrites++; // a write is billed once it was made
      if (op.op === "llm.complete") {
        const r = result as LlmResult;
        usage.llm++;
        usage.inputTokens += Number(r.inputTokens) || 0;
        usage.outputTokens += Number(r.outputTokens) || 0;
        usage.droppedSentences += Number(r.droppedSentences) || 0;
        usage.model = r.model ?? usage.model;
      }
      return result;
    },
  };
}

export async function executeAgent(agent: AgentDefinition, rawInput: unknown, opts: ExecuteOptions): Promise<RunOutcome> {
  const started = Date.now();
  const usage: RunUsage = { rpc: 0, logs: 0, fetch: 0, storeWrites: 0, llm: 0, inputTokens: 0, outputTokens: 0, droppedSentences: 0, model: null, latencyMs: 0 };
  let guard: SecretGuard | undefined;
  const fail = (kind: FailKind, reason: string, publicReason?: string): RunOutcome => {
    usage.latencyMs = Date.now() - started;
    // an error message may quote what the agent sent: a secret never leaves in it
    if (guard && !guard.empty) {
      reason = guard.redact(reason);
      if (publicReason) publicReason = guard.redact(publicReason);
    }
    return { ok: false, kind, reason, ...(publicReason ? { publicReason } : {}), usage };
  };

  const prepared = prepareCall(agent, opts.command, rawInput, opts.settings);
  if (!prepared.ok) return fail(prepared.kind, prepared.reason);

  // only the declared names reach the agent; a required secret that is missing is a setting the owner has not finished
  const secrets: Record<string, string | undefined> = {};
  for (const spec of agent.secrets ?? []) {
    const v = opts.secrets?.[spec.name];
    if (typeof v === "string" && v.length > 0) secrets[spec.name] = v;
    else if (spec.required) return fail("invalid-settings", `the secret "${spec.name}" is not set`, `this agent needs its owner to add the key "${spec.label}" in its settings`);
  }

  guard = createSecretGuard(secrets, agent.secrets ?? []);

  const now = opts.now ?? (() => new Date());
  const abort = new AbortController();
  const ctx = createContext({ permissions: agent.permissions, backend: guardBackend(counting(opts.backend, usage), guard), options: prepared.options, resources: prepared.resources, signal: abort.signal, now, limits: opts.limits, secrets });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new TimeoutError(`the agent ran longer than its ${agent.timeoutMs} ms`));
    }, agent.timeoutMs);
  });

  let raw: unknown;
  try {
    raw = await Promise.race([agent.run(ctx as never, prepared.command.name, prepared.input), deadline]);
  } catch (e) {
    const sdk = findSdkError(e);
    if (sdk instanceof AgentFailure) return fail("failure", sdk.message, sdk.publicReason);
    if (sdk instanceof PermissionError) return fail("permission", sdk.message);
    if (sdk instanceof LimitError) return fail("limit", sdk.message);
    if (sdk instanceof TimeoutError) return fail("timeout", sdk.message);
    return fail("error", e instanceof Error ? e.message.slice(0, 300) : String(e).slice(0, 300));
  } finally {
    if (timer) clearTimeout(timer);
  }

  const parsed = prepared.command.output.safeParse(raw);
  if (!parsed.success) return fail("bad-output", `the answer did not match the output schema: ${issue(parsed.error)}`, "the agent could not produce a valid answer");
  const body = parsed.data as Record<string, unknown>;

  // where the numbers come from and when: the agent's own stamp wins (Token Safety says "rpc, goplus"), the platform fills in what is missing
  const output: Record<string, unknown> = {
    ...body,
    asOf: typeof body.asOf === "string" ? body.asOf : typeof body.checkedAt === "string" ? body.checkedAt : typeof body.fetchedAt === "string" ? body.fetchedAt : now().toISOString(),
    sources: Array.isArray(body.sources) && body.sources.length > 0 ? body.sources : [...agent.dataSources],
  };
  // an answer never carries a secret, in any form the guard knows
  const leaked = guard.find(JSON.stringify(output));
  if (leaked.length > 0) return fail("permission", `the answer contained the secret "${leaked[0]}"`, "the agent could not produce an answer");
  const hits = scanOutput(output, agent.freeTextKeys);
  if (hits.length > 0) return fail("wording", `the answer failed the wording check at ${hits[0]!.path} ("${hits[0]!.phrase}")`, "the agent could not produce an answer that meets the platform's wording rules");

  usage.latencyMs = Date.now() - started;
  return { ok: true, command: prepared.command.name, output, asOf: output.asOf as string, usage };
}
