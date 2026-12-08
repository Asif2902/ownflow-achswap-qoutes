import { isAgentDefinition, type AgentDefinition } from "../defineAgent.js";
import type { Backend, Op } from "../ops.js";
import { executeAgent, type RunOutcome } from "../run.js";
import { encode, fromWireError, parseHostMessage, toWireError, type Reply } from "./protocol.js";

/**
 * The agent's side of the sandbox. A bundled agent ends with `await serveAgent(agent)`: it reads ONE job, runs it through the same `executeAgent` as
 * everywhere else, and sends every `ctx` call out as a message instead of doing it. Inside the sandbox nothing else is reachable (no network, no files,
 * no environment), so the platform's answers are the only way to the outside.
 */
export interface SandboxIo {
  /** The host's messages, one line each (without the newline). */
  lines: AsyncIterable<string>;
  write(line: string): void;
  /** Ends the process once the answer is written. */
  exit(code: number): void;
}

const empty = (reason: string): RunOutcome => ({ ok: false, kind: "error", reason, usage: { rpc: 0, logs: 0, fetch: 0, storeWrites: 0, llm: 0, inputTokens: 0, outputTokens: 0, droppedSentences: 0, model: null, latencyMs: 0 } });

export async function serveAgent(agent: unknown, io: SandboxIo = denoIo()): Promise<void> {
  const send = (m: Parameters<typeof encode>[0]) => io.write(encode(m));
  const finish = (outcome: RunOutcome) => {
    let line: string;
    try {
      line = encode({ t: "done", outcome });
    } catch {
      line = encode({ t: "done", outcome: empty("the answer is too large") });
    }
    io.write(line);
    io.exit(0);
  };

  const iterator = io.lines[Symbol.asyncIterator]();
  const first = await iterator.next();
  const job = first.done ? undefined : parseHostMessage(first.value);
  if (!job || job.t !== "job") return finish(empty("the sandbox did not receive a job"));
  if (!isAgentDefinition(agent)) return finish(empty("the bundle does not export an agent"));

  // every op waits for its reply; replies are read in the background for as long as the run lasts
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let nextId = 0;
  void (async () => {
    for (;;) {
      const r = await iterator.next();
      if (r.done) break;
      const m = parseHostMessage(r.value);
      if (!m || m.t !== "reply") continue;
      const waiter = pending.get(m.id);
      if (!waiter) continue;
      pending.delete(m.id);
      const reply = m as Reply;
      if (reply.ok) waiter.resolve(reply.value);
      else waiter.reject(fromWireError(reply.error));
    }
    // the host went away: nothing will be answered any more
    for (const w of pending.values()) w.reject(new Error("the platform closed the channel"));
    pending.clear();
  })();

  const backend: Backend = {
    call(op: Op) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        try {
          send({ t: "op", id, op });
        } catch (e) {
          pending.delete(id);
          reject(e instanceof Error ? e : new Error(String(e)));
        }
      });
    },
  };

  let outcome: RunOutcome;
  try {
    outcome = await executeAgent(agent as AgentDefinition, job.input, { ...(job.command ? { command: job.command } : {}), settings: job.settings, backend, ...(job.limits ? { limits: job.limits } : {}), ...(job.secrets ? { secrets: job.secrets } : {}) });
  } catch (e) {
    outcome = empty(toWireError(e).message);
  }
  finish(outcome);
}

/** The process's own stdin and stdout, under Deno. Only used inside the sandbox; tests pass their own `SandboxIo`. */
interface DenoLike {
  stdin: { readable: ReadableStream<Uint8Array> };
  stdout: { writeSync(p: Uint8Array): number };
  exit(code: number): never;
}

function denoIo(): SandboxIo {
  const deno = (globalThis as { Deno?: DenoLike }).Deno;
  if (!deno) throw new Error("serveAgent runs inside the Deno sandbox; tests pass their own io");
  const encoder = new TextEncoder();
  return {
    lines: readLines(deno.stdin.readable),
    write(line) {
      const bytes = encoder.encode(line);
      for (let at = 0; at < bytes.length; ) at += deno.stdout.writeSync(bytes.subarray(at));
    },
    exit: (code) => deno.exit(code),
  };
}

/** Splits a byte stream into lines; a line longer than a message may be ends the stream. */
export async function* readLines(stream: ReadableStream<Uint8Array>, maxChars = 1_000_000): AsyncGenerator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      yield buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
    }
    if (buffer.length > maxChars) return;
  }
  if (buffer.length > 0) yield buffer;
}
