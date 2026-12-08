import { PermissionError } from "./errors.js";
import type { Backend, Op } from "./ops.js";
import { hostAllowed, providerOfHost, type Permissions } from "./permissions.js";

/**
 * Secrets: the keys an agent needs (an API key, a token, a private key) that may not be written in its code. The agent DECLARES them; its owner types each
 * value into the agent's settings, where the platform stores it encrypted; at run time the value is handed to the agent as `ctx.secrets.<name>`.
 *
 * The agent's code sees its own secrets (the owner's decision), so the platform watches where they GO instead: a value may leave only to the hosts its
 * declaration names, never to a model, never into the cache, never into an answer; logs and errors have it removed. `createSecretGuard` is that watch,
 * shared by the platform's backend and the test harness. What it cannot see: a value the code reversed, split or encrypted before sending it. A reviewer
 * reads the code for that.
 */
export const MAX_SECRETS = 10;
/** A value is 8 to 4,000 characters: a shorter one would match ordinary text everywhere. */
export const MIN_SECRET_CHARS = 8;
export const MAX_SECRET_CHARS = 4_000;
const NAME = /^[a-z][a-zA-Z0-9]{1,39}$/;

export type SecretKind = "apiKey" | "privateKey";

export interface SecretInput {
  label: string;
  /** Where the owner gets it, in one sentence. */
  help?: string;
  /** The hosts this value may be sent to (a host and its subdomains); each must also be in `permissions.fetch`. A private key may list none (it only signs). */
  hosts: string[];
  /** "privateKey": the owner is warned never to use a main wallet, and must confirm. */
  kind?: SecretKind;
  /** The agent runs without it (`ctx.secrets.<name>` is undefined). */
  optional?: boolean;
}

export interface SecretSpec {
  name: string;
  label: string;
  help: string;
  hosts: string[];
  kind: SecretKind;
  required: boolean;
}

/** `s.secret({...})`: the declaration of one secret (a plain object; the value never appears in code). */
export const secret = (o: SecretInput): SecretInput => o;

/** Checks the declarations against the agent's permissions; returns them in the manifest's form (sorted by name). */
export function normalizeSecrets(input: unknown, permissions: Permissions | undefined, problems: string[]): SecretSpec[] {
  if (input === undefined) return [];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    problems.push("secrets must be an object of s.secret({...})");
    return [];
  }
  const entries = Object.entries(input as Record<string, SecretInput>);
  if (entries.length > MAX_SECRETS) problems.push(`an agent declares at most ${MAX_SECRETS} secrets`);
  const out: SecretSpec[] = [];
  for (const [name, s] of entries) {
    const where = `secrets.${name}`;
    if (!NAME.test(name)) problems.push(`${where}: a secret's name is camelCase, 2 to 40 letters and digits`);
    if (typeof s?.label !== "string" || s.label.trim().length < 2 || s.label.length > 60) problems.push(`${where}: label must be 2 to 60 characters`);
    if (s?.help !== undefined && (typeof s.help !== "string" || s.help.length > 200)) problems.push(`${where}: help is at most 200 characters`);
    const kind = s?.kind ?? "apiKey";
    if (kind !== "apiKey" && kind !== "privateKey") problems.push(`${where}: kind is "apiKey" or "privateKey"`);
    const hosts = Array.isArray(s?.hosts) ? s.hosts.map((h) => (typeof h === "string" ? h.toLowerCase() : "")) : null;
    if (!hosts) problems.push(`${where}: hosts must list where the value may be sent`);
    else {
      if (hosts.length === 0 && kind !== "privateKey") problems.push(`${where}: hosts must name at least one host`);
      if (hosts.length > 5) problems.push(`${where}: at most 5 hosts`);
      for (const h of hosts) {
        if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h)) problems.push(`${where}: "${h}" is not a host like api.example.com`);
        else if (providerOfHost(h)) problems.push(`${where}: ${h} is a data provider the platform holds the key for`);
        else if (permissions && (permissions.fetch === "any-public" || !hostAllowed(h, permissions.fetch))) problems.push(`${where}: ${h} must be in permissions.fetch`);
      }
    }
    if (permissions?.fetch === "any-public") problems.push(`${where}: an agent with permissions.fetch "any-public" cannot have secrets`);
    out.push({ name, label: s?.label ?? "", help: s?.help ?? "", hosts: hosts ?? [], kind, required: s?.optional !== true });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Why a value cannot be saved (never repeats the value). */
export function secretValueProblem(value: unknown, kind: SecretKind): string | undefined {
  if (typeof value !== "string") return "the value must be text";
  const v = value.trim();
  if (v.length < MIN_SECRET_CHARS || v.length > MAX_SECRET_CHARS) return `the value must be ${MIN_SECRET_CHARS} to ${MAX_SECRET_CHARS} characters`;
  if (/[^\x20-\x7e]/.test(v)) return "the value must be plain printable text (no line breaks)";
  if (kind === "privateKey" && !/^(0x)?[0-9a-fA-F]{64}$/.test(v)) return "a private key is 64 hex characters (with or without 0x)";
  return undefined;
}

// ---- the guard ----------------------------------------------------------------------------------------------------------------------------------------

const toBase64 = (s: string) => {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};
const fromBase64 = (s: string): string | undefined => {
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "="));
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return undefined;
  }
};

/** The ways a text may carry a value: as it is, URL-encoded, and inside base64 (a whole token decoded: Basic auth, a JWT part, a base64 body). */
function views(text: string): string[] {
  const out = [text];
  try {
    const decoded = decodeURIComponent(text.replace(/\+/g, " "));
    if (decoded !== text) out.push(decoded);
  } catch {
    // not URL-encoded
  }
  for (const token of text.match(/[A-Za-z0-9+/_-]{12,}={0,2}/g) ?? []) {
    const d = fromBase64(token);
    if (d) out.push(d);
  }
  return out;
}

export interface SecretGuard {
  /** The names of the secrets the text carries, in any form `views` knows. */
  find(text: string): string[];
  /** The text with every value (and its URL-encoded and base64 forms) replaced by `[secret:name]`. */
  redact(text: string): string;
  /** Redacts every string inside a JSON value. */
  redactJson<T>(value: T): T;
  /** The secrets that may NOT go to this host among those the text carries (empty = fine). */
  notAllowedFor(host: string, text: string): string[];
  readonly empty: boolean;
}

/** Built per run from the values the agent was given (only values of the minimum length are watched). */
export function createSecretGuard(values: Record<string, string | undefined>, specs: readonly Pick<SecretSpec, "name" | "hosts">[]): SecretGuard {
  const watched = Object.entries(values).filter((e): e is [string, string] => typeof e[1] === "string" && e[1].length >= MIN_SECRET_CHARS);
  const hostsOf = new Map(specs.map((s) => [s.name, s.hosts]));
  const forms = watched.map(([name, v]) => ({ name, forms: [...new Set([v, encodeURIComponent(v), toBase64(v), toBase64(v).replace(/=+$/, "")])].sort((a, b) => b.length - a.length) }));

  const find = (text: string) => {
    if (!text || forms.length === 0) return [];
    const all = views(text);
    return forms.filter((f) => all.some((t) => f.forms.some((x) => t.includes(x)))).map((f) => f.name);
  };
  const redact = (text: string) => {
    let out = text;
    for (const f of forms) for (const x of f.forms) out = out.split(x).join(`[secret:${f.name}]`);
    // a value hidden inside a base64 token: the whole token goes
    if (forms.length > 0) out = out.replace(/[A-Za-z0-9+/_-]{12,}={0,2}/g, (token) => (find(token).length > 0 ? "[secret]" : token));
    return out;
  };
  const redactJson = <T>(value: T): T => {
    if (typeof value === "string") return redact(value) as T;
    if (Array.isArray(value)) return value.map(redactJson) as T;
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [redact(k), redactJson(v)])) as T;
    return value;
  };
  return {
    find,
    redact,
    redactJson,
    notAllowedFor: (host, text) => find(text).filter((name) => !hostAllowed(host, hostsOf.get(name) ?? [])),
    empty: forms.length === 0,
  };
}

/**
 * Wraps a backend so that no op carries a secret where it may not go: a request only to the hosts the secret names, never to a model or into the cache;
 * a log line has it removed. The SDK wraps its own backend with it, and the PLATFORM wraps its backend again (an agent in a sandbox controls its own SDK).
 */
export function guardBackend(inner: Backend, guard: SecretGuard): Backend {
  if (guard.empty) return inner;
  return {
    async call(op: Op, signal?: AbortSignal) {
      switch (op.op) {
        case "fetch": {
          let host = "";
          try {
            host = new URL(op.url).hostname;
          } catch {
            // the backend refuses a bad URL itself
          }
          const carried = [op.url, op.body ?? "", ...Object.entries(op.headers ?? {}).flat()].join("\n");
          const bad = guard.notAllowedFor(host, carried);
          if (bad.length > 0) throw new PermissionError(`the secret "${bad[0]}" may not be sent to ${host || "that address"}`);
          break;
        }
        case "llm.complete":
          if (guard.find(`${op.system ?? ""}\n${op.user}`).length > 0) throw new PermissionError("a secret may never be sent to a model");
          break;
        case "cache.set":
          if (guard.find(JSON.stringify(op.value) + op.key).length > 0) throw new PermissionError("a secret may never be put in the cache");
          break;
        case "cache.get":
          if (guard.find(op.key).length > 0) throw new PermissionError("a secret may never be part of a cache key");
          break;
        case "store.set":
          if (guard.find(JSON.stringify(op.value) + op.key).length > 0) throw new PermissionError("a secret may never be put in the store");
          break;
        case "store.get":
        case "store.delete":
          if (guard.find(op.key).length > 0) throw new PermissionError("a secret may never be part of a store key");
          break;
        case "store.list":
          if (op.prefix && guard.find(op.prefix).length > 0) throw new PermissionError("a secret may never be part of a store key");
          break;
        case "log":
          return inner.call({ ...op, message: guard.redact(op.message), ...(op.data === undefined ? {} : { data: guard.redactJson(op.data) }) }, signal);
        default:
          break;
      }
      return inner.call(op, signal);
    },
  };
}
