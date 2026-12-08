import { describe, expect, it } from "vitest";
import { baseDef } from "../defineAgent.test.js";
import { AgentFailure, defineAgent, LimitError, PermissionError, TimeoutError, type Op } from "../index.js";
import { encode, fromWireError, MAX_MESSAGE_CHARS, parseHostMessage, parseSandboxMessage, toWireError, type SandboxMessage } from "./protocol.js";
import { readLines, serveAgent, type SandboxIo } from "./serve.js";

/** A fake stdin/stdout: the test plays the host. */
function channel() {
  const queue: string[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  const out: SandboxMessage[] = [];
  let onOp: ((id: number, op: Op) => void) | undefined;
  let exited: number | undefined;
  const io: SandboxIo = {
    lines: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          if (queue.length > 0) {
            yield queue.shift()!;
            continue;
          }
          if (closed) return;
          await new Promise<void>((r) => (wake = r));
        }
      },
    },
    write(line) {
      expect(line.endsWith("\n")).toBe(true);
      const m = parseSandboxMessage(line.slice(0, -1))!;
      out.push(m);
      if (m.t === "op") onOp?.(m.id, m.op);
    },
    exit(code) {
      exited = code;
    },
  };
  const push = (line: string) => {
    queue.push(line);
    wake?.();
  };
  return {
    io,
    out,
    send: (m: Parameters<typeof encode>[0]) => push(encode(m).slice(0, -1)),
    raw: push,
    close: () => {
      closed = true;
      wake?.();
    },
    answer: (fn: (id: number, op: Op) => void) => (onOp = fn),
    exited: () => exited,
  };
}

const make = (over: Record<string, unknown> = {}) => defineAgent({ ...baseDef(), ...over } as never);
const done = (c: ReturnType<typeof channel>) => c.out.find((m) => m.t === "done") as Extract<SandboxMessage, { t: "done" }> | undefined;

describe("sandbox protocol", () => {
  it("one message is one line, and what one side writes the other side reads back", () => {
    const line = encode({ t: "job", command: "default", input: { value: 2 }, settings: {} });
    expect(line.endsWith("\n")).toBe(true);
    expect(parseHostMessage(line.trim())).toEqual({ t: "job", command: "default", input: { value: 2 }, settings: {} });
    expect(parseSandboxMessage(encode({ t: "op", id: 1, op: { op: "cache.get", key: "k" } }).trim())).toEqual({ t: "op", id: 1, op: { op: "cache.get", key: "k" } });
  });

  it("ignores anything that is not a message it knows, and refuses a line that is too long", () => {
    for (const bad of ["", "nope", "[]", "1", '{"t":"op","id":0,"op":{"op":"x"}}', '{"t":"op","id":1.5,"op":{"op":"x"}}', '{"t":"reply","id":1,"ok":false,"error":{"kind":"evil","message":"x"}}', '{"t":"done","outcome":{}}']) {
      expect(parseHostMessage(bad) ?? parseSandboxMessage(bad)).toBeUndefined();
    }
    expect(parseSandboxMessage(`{"t":"op","id":1,"op":{"op":"log","message":"${"x".repeat(MAX_MESSAGE_CHARS)}"}}`)).toBeUndefined();
    expect(() => encode({ t: "op", id: 1, op: { op: "log", level: "info", message: "x".repeat(MAX_MESSAGE_CHARS) } })).toThrow(LimitError);
  });

  it("keeps the kind of an SDK error across the wire, and nothing more of any other error", () => {
    const back = (e: unknown) => fromWireError(toWireError(e));
    const f = back(new AgentFailure("no data", "the chain could not be read"));
    expect(f).toBeInstanceOf(AgentFailure);
    expect((f as AgentFailure).publicReason).toBe("the chain could not be read");
    expect(back(new PermissionError("x"))).toBeInstanceOf(PermissionError);
    expect(back(new LimitError("x"))).toBeInstanceOf(LimitError);
    expect(back(new TimeoutError("x"))).toBeInstanceOf(TimeoutError);
    const other = back(new TypeError("y".repeat(1000)));
    expect(other.constructor).toBe(Error);
    expect(other.message.length).toBe(300);
  });

  it("splits a byte stream into lines", async () => {
    const bytes = new TextEncoder().encode('{"a":1}\n{"b":\n2}\nlast');
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes.subarray(0, 5));
        c.enqueue(bytes.subarray(5));
        c.close();
      },
    });
    const lines: string[] = [];
    for await (const l of readLines(stream)) lines.push(l);
    expect(lines).toEqual(['{"a":1}', '{"b":', "2}", "last"]);
  });
});

describe("serveAgent: the agent's side of the sandbox", () => {
  it("runs the job through executeAgent and sends the answer, then exits", async () => {
    const c = channel();
    c.send({ t: "job", input: { value: "21" }, settings: {} });
    await serveAgent(make(), c.io);
    expect(done(c)?.outcome).toMatchObject({ ok: true, output: { result: 21 } });
    expect(c.exited()).toBe(0);
  });

  it("sends every ctx call out as an op and continues with the host's reply", async () => {
    const c = channel();
    const agent = make({
      run: async (ctx: { cache: { get(k: string): Promise<unknown>; set(k: string, v: unknown): Promise<void> } }, input: { value: number }) => {
        const seen = (await ctx.cache.get("seen")) as number | undefined;
        await ctx.cache.set("seen", input.value);
        return { result: (seen ?? 0) + input.value };
      },
    });
    const ops: Op[] = [];
    c.answer((id, op) => {
      ops.push(op);
      c.send(op.op === "cache.get" ? { t: "reply", id, ok: true, value: 40 } : { t: "reply", id, ok: true, value: null });
    });
    c.send({ t: "job", input: { value: 2 }, settings: {} });
    await serveAgent(agent, c.io);
    expect(ops).toEqual([{ op: "cache.get", key: "seen" }, { op: "cache.set", key: "seen", value: 2, ttlSeconds: 60 }]);
    expect(done(c)?.outcome).toMatchObject({ ok: true, output: { result: 42 } });
  });

  it("an op the host refuses fails the run with the same kind as in process", async () => {
    const c = channel();
    const agent = make({ run: async (ctx: { cache: { get(k: string): Promise<unknown> } }) => (await ctx.cache.get("k"), { result: 1 }) });
    c.answer((id) => c.send({ t: "reply", id, ok: false, error: { kind: "failure", message: "down", publicReason: "try later" } }));
    c.send({ t: "job", input: { value: 1 }, settings: {} });
    await serveAgent(agent, c.io);
    expect(done(c)?.outcome).toMatchObject({ ok: false, kind: "failure", reason: "down", publicReason: "try later" });
  });

  it("refuses to run without a job, or when the bundle exports something that is not an agent", async () => {
    const noJob = channel();
    noJob.raw("not json");
    await serveAgent(make(), noJob.io);
    expect(done(noJob)?.outcome).toMatchObject({ ok: false, kind: "error", reason: "the sandbox did not receive a job" });

    const notAgent = channel();
    notAgent.send({ t: "job", input: {}, settings: {} });
    await serveAgent({ run: () => 1 }, notAgent.io);
    expect(done(notAgent)?.outcome).toMatchObject({ ok: false, reason: "the bundle does not export an agent" });
  });

  it("a host that goes away fails the waiting op instead of hanging", async () => {
    const c = channel();
    const agent = make({ run: async (ctx: { cache: { get(k: string): Promise<unknown> } }) => (await ctx.cache.get("k"), { result: 1 }) });
    c.answer(() => c.close());
    c.send({ t: "job", input: { value: 1 }, settings: {} });
    await serveAgent(agent, c.io);
    expect(done(c)?.outcome).toMatchObject({ ok: false, kind: "error", reason: "the platform closed the channel" });
  });
});
