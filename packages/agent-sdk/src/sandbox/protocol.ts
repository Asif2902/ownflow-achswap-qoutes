import { AgentFailure, LimitError, PermissionError, TimeoutError } from "../errors.js";
import type { CallLimits, Op } from "../ops.js";
import type { RunOutcome, SettingsInput } from "../run.js";

/**
 * The wire between the platform (the host) and an agent running in a sandbox: one JSON message per line, over the sandbox's stdin and stdout.
 *
 *   host    -> sandbox   {t:"job"}                     once, first: what to run
 *   sandbox -> host      {t:"op", id, op}              every ctx call (the same `Op` the in-process backend receives)
 *   host    -> sandbox   {t:"reply", id, ok, ...}      the answer to that op, or the error it failed with
 *   sandbox -> host      {t:"done", outcome}           once, last: what executeAgent returned
 *
 * The sandbox is never trusted: the host re-checks every op, counts the usage itself and checks the answer again. This file only shapes and parses.
 */
export const MAX_MESSAGE_CHARS = 1_000_000;

export type WireErrorKind = "permission" | "limit" | "timeout" | "failure" | "error";
export interface WireError {
  kind: WireErrorKind;
  message: string;
  publicReason?: string;
}

export interface Job {
  t: "job";
  command?: string;
  input: unknown;
  settings: SettingsInput;
  limits?: Partial<CallLimits>;
  /** The owner's values for the agent's declared secrets (the agent's own; the process environment stays empty). */
  secrets?: Record<string, string>;
}
export type Reply = { t: "reply"; id: number; ok: true; value?: unknown } | { t: "reply"; id: number; ok: false; error: WireError };
export type HostMessage = Job | Reply;

export type OpMessage = { t: "op"; id: number; op: Op };
export type DoneMessage = { t: "done"; outcome: RunOutcome };
export type SandboxMessage = OpMessage | DoneMessage;

/** One message as one line. Throws when it would be longer than a message may be. */
export function encode(message: HostMessage | SandboxMessage): string {
  const line = JSON.stringify(message);
  if (line.length > MAX_MESSAGE_CHARS) throw new LimitError(`a message is at most ${MAX_MESSAGE_CHARS} characters`);
  return `${line}\n`;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const KINDS = new Set<WireErrorKind>(["permission", "limit", "timeout", "failure", "error"]);

function parse(line: string): Record<string, unknown> | undefined {
  if (line.length > MAX_MESSAGE_CHARS) return undefined;
  try {
    const v: unknown = JSON.parse(line);
    return isObject(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** What the sandbox reads. undefined = not a message it understands. */
export function parseHostMessage(line: string): HostMessage | undefined {
  const m = parse(line);
  if (!m) return undefined;
  if (m.t === "job") {
    if (m.command !== undefined && typeof m.command !== "string") return undefined;
    if (m.settings !== undefined && !isObject(m.settings)) return undefined;
    if (m.limits !== undefined && !isObject(m.limits)) return undefined;
    if (m.secrets !== undefined && (!isObject(m.secrets) || Object.values(m.secrets).some((v) => typeof v !== "string"))) return undefined;
    return { t: "job", ...(typeof m.command === "string" ? { command: m.command } : {}), input: m.input ?? {}, settings: (m.settings ?? {}) as SettingsInput, ...(m.limits ? { limits: m.limits as Partial<CallLimits> } : {}), ...(m.secrets ? { secrets: m.secrets as Record<string, string> } : {}) };
  }
  if (m.t === "reply" && isId(m.id)) {
    if (m.ok === true) return { t: "reply", id: m.id, ok: true, ...("value" in m ? { value: m.value } : {}) };
    const e = m.error;
    if (m.ok === false && isObject(e) && KINDS.has(e.kind as WireErrorKind) && typeof e.message === "string") {
      return { t: "reply", id: m.id, ok: false, error: { kind: e.kind as WireErrorKind, message: e.message, ...(typeof e.publicReason === "string" ? { publicReason: e.publicReason } : {}) } };
    }
  }
  return undefined;
}

/** What the host reads. The op itself is only shaped here: the host's backend checks what it asks for. */
export function parseSandboxMessage(line: string): SandboxMessage | undefined {
  const m = parse(line);
  if (!m) return undefined;
  if (m.t === "op" && isId(m.id) && isObject(m.op) && typeof m.op.op === "string") return { t: "op", id: m.id, op: m.op as unknown as Op };
  if (m.t === "done" && isObject(m.outcome) && typeof m.outcome.ok === "boolean") return { t: "done", outcome: m.outcome as unknown as RunOutcome };
  return undefined;
}

/** An exception, as the other side can rebuild it. Only the SDK's own errors keep their kind; anything else is a plain error with a short message. */
export function toWireError(e: unknown): WireError {
  if (e instanceof AgentFailure) return { kind: "failure", message: e.message, ...(e.publicReason ? { publicReason: e.publicReason } : {}) };
  if (e instanceof PermissionError) return { kind: "permission", message: e.message };
  if (e instanceof LimitError) return { kind: "limit", message: e.message };
  if (e instanceof TimeoutError) return { kind: "timeout", message: e.message };
  return { kind: "error", message: (e instanceof Error ? e.message : String(e)).slice(0, 300) };
}

export function fromWireError(w: WireError): Error {
  switch (w.kind) {
    case "failure":
      return new AgentFailure(w.message, w.publicReason);
    case "permission":
      return new PermissionError(w.message);
    case "limit":
      return new LimitError(w.message);
    case "timeout":
      return new TimeoutError(w.message);
    default:
      return new Error(w.message);
  }
}
