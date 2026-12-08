// A developer's run of the agent's SANDBOX BUNDLE in Deno (`pnpm agent:serve --sandbox`): the same program and the same flags the platform uses (no
// --allow-* at all: no network, no files, no environment), so what works here works there. The developer's own code, so this is a check, not a guard:
// the platform's runner (apps/agent-api, gateway/runtime/sandbox.ts) checks every answer again; here the ops go to the same live backend as agent:run.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { encode, parseSandboxMessage, toWireError } from "@ownflow/agent-sdk/sandbox";

/** The same command line as the platform's sandbox. */
export const denoArgs = (bundleFile, memoryMb = 128) => ["run", "--no-prompt", "--no-config", "--no-remote", "--no-npm", "--no-lock", `--v8-flags=--max-old-space-size=${memoryMb}`, bundleFile];

/** Deno's full path from DENO_PATH or the PATH, or null when it is not installed. */
export function findDeno(env = process.env) {
  const given = env.DENO_PATH;
  if (given && isAbsolute(given)) return existsSync(given) ? given : null;
  const names = process.platform === "win32" ? ["deno.exe", "deno"] : ["deno"];
  for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean)) {
    for (const n of names) {
      const p = join(dir, n);
      if (existsSync(p) && statSync(p).isFile()) return p;
    }
  }
  return null;
}

/** Runs one job: `{ command?, input, settings, secrets }` -> the run's outcome (what the SDK inside the sandbox reported). */
export function denoRunner({ denoPath, bundleFile, backend, timeoutMs, spawnFn = spawn }) {
  const scratch = join(tmpdir(), "ownflow-deno-dev");
  mkdirSync(scratch, { recursive: true });
  return {
    run(job) {
      return new Promise((resolve) => {
        const fail = (reason) => resolve({ ok: false, kind: "error", reason, usage: { rpc: 0, logs: 0, fetch: 0, storeWrites: 0, llm: 0, inputTokens: 0, outputTokens: 0, droppedSentences: 0, model: null, latencyMs: 0 } });
        const child = spawnFn(denoPath, denoArgs(bundleFile), { env: { DENO_DIR: join(scratch, "cache"), NO_COLOR: "1" }, cwd: scratch, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
        let done = false;
        let buffer = "";
        let stderr = "";
        const abort = new AbortController();
        const end = (outcome) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          abort.abort();
          child.kill("SIGKILL");
          if (!outcome.ok && stderr) console.error(`[deno] ${stderr.slice(0, 2000)}`);
          resolve(outcome);
        };
        const timer = setTimeout(() => end({ ok: false, kind: "timeout", reason: `the agent ran longer than ${timeoutMs} ms`, usage: {} }), timeoutMs + 2_000);
        const reply = (m) => !done && child.stdin.write(encode(m));
        child.stdout.on("data", (chunk) => {
          buffer += chunk.toString("utf8");
          let nl;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, nl);
            buffer = buffer.slice(nl + 1);
            const m = parseSandboxMessage(line);
            if (!m) return end({ ok: false, kind: "error", reason: "the sandbox sent something that is not a message", usage: {} });
            if (m.t === "done") return end(m.outcome);
            backend
              .call(m.op, abort.signal)
              .then((value) => reply({ t: "reply", id: m.id, ok: true, ...(value === undefined ? {} : { value }) }))
              .catch((e) => reply({ t: "reply", id: m.id, ok: false, error: toWireError(e) }));
          }
        });
        child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));
        child.on("error", (e) => {
          clearTimeout(timer);
          if (!done) {
            done = true;
            fail(`Deno could not start: ${e.message}`);
          }
        });
        child.on("exit", (code) => end({ ok: false, kind: "error", reason: `the agent stopped without an answer (exit ${code ?? "killed"})`, usage: {} }));
        reply({ t: "job", ...(job.command ? { command: job.command } : {}), input: job.input, settings: job.settings ?? {}, ...(job.secrets && Object.keys(job.secrets).length ? { secrets: job.secrets } : {}) });
      });
    },
  };
}
