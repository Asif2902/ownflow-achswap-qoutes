import { z, type ZodTypeAny } from "zod";
import { aiChoiceSchema, promptSchema, type AiChoice } from "./ai.js";
import type { AgentContext } from "./context.js";
import { asDisplayList, displayListSchema, type Display } from "./display.js";
import { permissionsSchema, type Permissions, type PermissionsInput } from "./permissions.js";
import { normalizeSecrets, type SecretInput, type SecretSpec } from "./secrets.js";

/**
 * defineAgent: the one way an agent is declared. An agent is a pure function of (ctx, command, input): everything it may reach is in its `permissions`,
 * everything it returns is checked against the command's `output` schema, and everything the platform needs to list it, price it and give its owner a settings
 * page is in this declaration, so the manifest is GENERATED from it and never written by hand.
 *
 * What an agent declares, besides who it is and what it may reach:
 *   options    the agent's own knobs                      (s.select, s.number, s.boolean, s.text)
 *   resources  the owner's data the agent works with      (s.glossary, s.tokenList, s.urlList, s.longText), size capped
 *   commands   named sub-actions, each with its own input, output, display and default price (a single-command agent writes input/output/display/run(ctx,input))
 *   presets    named starting points for the settings
 * The platform adds the rest: General, Pricing and Status for every instance, and AI Model + Prompt when `permissions.llm` is set.
 */
export const SDK_VERSION = "2.0.0";
export const AGENT_MARK = Symbol.for("ownflow.agent");

export const CATEGORIES = ["defi", "trading-data", "onchain", "stocks-research", "utility"] as const;
export type Category = (typeof CATEGORIES)[number];

export const MIN_PRICE_RAW = 1_000n; // 0.001 USDC
export const MAX_PRICE_RAW = 5_000_000n; // 5 USDC
export const MAX_COMMANDS = 6;
export const MAX_PRESETS = 6;

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const KEBAB = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

type AnyObject = z.ZodObject<z.ZodRawShape>;

/** How long a whole answer may be reused: a fixed number of seconds, or a range the owner may choose within (the "freshness" setting). */
export type CacheTtlInput = number | { default: number; min: number; max: number };
export interface CacheTtl {
  default: number;
  min: number;
  max: number;
}

/** What a preset sets: any of the groups it names (the rest stays as it is). */
export interface PresetInput {
  id: string;
  name: string;
  description: string;
  options?: Record<string, unknown>;
  resources?: Record<string, unknown>;
  prompt?: Partial<z.input<typeof promptSchema>>;
  ai?: AiChoice;
}
export interface Preset extends PresetInput {
  options: Record<string, unknown>;
  resources: Record<string, unknown>;
}

export interface AgentSettings<Op = unknown, Rs = unknown> {
  options: Op;
  resources: Rs;
}

interface BaseInput<Op extends AnyObject, Rs extends AnyObject> {
  /** kebab-case, 3 to 40 characters, equal to the agent's folder name. */
  id: string;
  name: string;
  description: string;
  category: Category;
  /** Semver. An instance pins the version it was made from. */
  version: string;
  /** USDC as a decimal string, 0.001 to 5: the price of the default command (a command may declare its own). The owner sets the real price of each command. */
  defaultPrice: string;
  /** Seconds a whole answer may be reused. A range lets the owner choose the freshness of THEIR instance. 0 = never. The platform does the caching. */
  cacheTtl: CacheTtlInput;
  /** The run is aborted after this long (1,000 to 60,000 ms). */
  timeoutMs: number;
  /** Where the facts come from, in words (shown in the catalog). */
  dataSources: string[];
  permissions?: PermissionsInput;
  /** The agent's knobs: every field needs a default (a new instance starts from {}). */
  options: Op;
  /** The owner's data; optional. */
  resources?: Rs;
  presets?: PresetInput[];
  /** Keys the owner types into the agent's settings (s.secret): the code reads them as ctx.secrets.<name>. */
  secrets?: Record<string, SecretInput>;
  /** An older environment flag that also switches this agent on (kept so existing .env files keep working). */
  legacyFlag?: string;
  /** Output keys that hold someone else's words (a token's name, a web page): the wording scan skips them. */
  freeTextKeys?: string[];
}

export interface CommandInput<I extends AnyObject = AnyObject, O extends ZodTypeAny = ZodTypeAny> {
  description: string;
  /** What a caller sends (query-string text is coerced). */
  input: I;
  /** What the command returns: JSON only. */
  output: O;
  display: Display | Display[];
  /** USDC, like `defaultPrice`; defaults to the agent's. */
  defaultPrice?: string;
}

/** A single-command agent: `input`, `output`, `display` and `run(ctx, input)` at the top. Its one command is called "default". */
export interface SingleAgentInput<I extends AnyObject, O extends ZodTypeAny, Op extends AnyObject, Rs extends AnyObject> extends BaseInput<Op, Rs> {
  input: I;
  output: O;
  display: Display | Display[];
  /** Runs BEFORE payment: a sentence refuses the call. Pure. */
  check?(input: z.output<I>, settings: AgentSettings<z.output<Op>, z.output<Rs>>): string | null;
  run(ctx: AgentContext<z.output<Op>, z.output<Rs>>, input: z.output<I>): Promise<z.input<O>>;
}

/** A multi-command agent: `commands` and `run(ctx, command, input)`. */
export interface MultiAgentInput<Op extends AnyObject, Rs extends AnyObject> extends BaseInput<Op, Rs> {
  commands: Record<string, CommandInput>;
  check?(command: string, input: any, settings: AgentSettings<z.output<Op>, z.output<Rs>>): string | null;
  run(ctx: AgentContext<z.output<Op>, z.output<Rs>>, command: string, input: any): Promise<unknown>;
}

export interface CommandSpec {
  name: string;
  description: string;
  input: ZodTypeAny;
  output: ZodTypeAny;
  display: Display[];
  defaultPriceRaw: bigint;
}

export interface AgentDefinition {
  readonly [AGENT_MARK]: true;
  readonly sdkVersion: string;
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly category: Category;
  readonly version: string;
  /** The default command's price, raw USDC units. */
  readonly defaultPriceRaw: bigint;
  readonly cacheTtl: CacheTtl;
  readonly timeoutMs: number;
  readonly dataSources: string[];
  /** The declared permissions with every default filled in. */
  readonly permissions: Permissions;
  readonly options: ZodTypeAny;
  readonly resources: ZodTypeAny;
  readonly commands: Record<string, CommandSpec>;
  /** The command `/a/:slug` runs: the only one, or null when there are several (the caller must name one). */
  readonly defaultCommand: string | null;
  readonly presets: Preset[];
  /** The declared secrets, sorted by name (no values: those are the owner's). */
  readonly secrets: SecretSpec[];
  readonly freeTextKeys: string[];
  readonly legacyFlag?: string;
  check?(command: string, input: unknown, settings: AgentSettings): string | null;
  run(ctx: AgentContext<any, any>, command: string, input: unknown): Promise<unknown>;
}

export class InvalidAgentError extends Error {
  constructor(id: string, problems: string[]) {
    super(`agent "${id}" is not valid:\n  - ${problems.join("\n  - ")}`);
    this.name = "InvalidAgentError";
  }
}

/** "0.01" -> 10000n (6 decimals). Undefined when it is not a USDC amount with at most 6 decimals. */
export function parsePriceRaw(price: string): bigint | undefined {
  const m = /^(\d{1,2})(?:\.(\d{1,6}))?$/.exec(price.trim());
  if (!m) return undefined;
  return BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0") || "0");
}

const isSchema = (v: unknown): v is ZodTypeAny => typeof (v as ZodTypeAny | undefined)?.safeParse === "function";
const isObjectSchema = (v: unknown): v is AnyObject => isSchema(v) && (v as { _def?: { typeName?: string } })._def?.typeName === "ZodObject";

function normalizeTtl(t: CacheTtlInput, problems: string[]): CacheTtl {
  const ttl = typeof t === "number" ? { default: t, min: t, max: t } : t;
  const ok = (n: unknown) => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 86_400;
  if (!ttl || !ok(ttl.default) || !ok(ttl.min) || !ok(ttl.max)) problems.push("cacheTtl must be whole seconds from 0 to 86400 (or { default, min, max })");
  else if (!(ttl.min <= ttl.default && ttl.default <= ttl.max)) problems.push("cacheTtl needs min <= default <= max");
  return ttl as CacheTtl;
}

function priceOf(text: string | undefined, fallback: bigint, where: string, problems: string[]): bigint {
  if (text === undefined) return fallback;
  const raw = typeof text === "string" ? parsePriceRaw(text) : undefined;
  if (raw === undefined) problems.push(`${where} must be a USDC amount as text, like "0.01" (at most 6 decimals)`);
  else if (raw < MIN_PRICE_RAW || raw > MAX_PRICE_RAW) problems.push(`${where} must be between 0.001 and 5 USDC`);
  return raw ?? fallback;
}

const firstIssue = (e: z.ZodError) => `${e.issues[0]?.path.join(".") ?? ""} ${e.issues[0]?.message ?? "invalid"}`.trim();

export function defineAgent<I extends AnyObject, O extends ZodTypeAny, Op extends AnyObject, Rs extends AnyObject = z.ZodObject<{}>>(def: SingleAgentInput<I, O, Op, Rs>): AgentDefinition;
export function defineAgent<Op extends AnyObject, Rs extends AnyObject = z.ZodObject<{}>>(def: MultiAgentInput<Op, Rs>): AgentDefinition;
export function defineAgent(def: SingleAgentInput<any, any, any, any> | MultiAgentInput<any, any>): AgentDefinition {
  const problems: string[] = [];
  const d = def as SingleAgentInput<any, any, any, any> & MultiAgentInput<any, any>;
  if (typeof d.id !== "string" || !KEBAB.test(d.id) || d.id.length < 3 || d.id.length > 40) problems.push("id must be kebab-case, 3 to 40 characters");
  if (typeof d.name !== "string" || d.name.trim().length < 2 || d.name.length > 60) problems.push("name must be 2 to 60 characters");
  if (typeof d.description !== "string" || d.description.trim().length < 10 || d.description.length > 400) problems.push("description must be 10 to 400 characters");
  if (!CATEGORIES.includes(d.category)) problems.push(`category must be one of: ${CATEGORIES.join(", ")}`);
  if (typeof d.version !== "string" || !SEMVER.test(d.version)) problems.push("version must be semver (major.minor.patch)");
  const defaultPriceRaw = priceOf(d.defaultPrice === undefined ? "" : d.defaultPrice, 0n, "defaultPrice", problems);
  const cacheTtl = normalizeTtl(d.cacheTtl, problems);
  if (!Number.isInteger(d.timeoutMs) || d.timeoutMs < 1_000 || d.timeoutMs > 60_000) problems.push("timeoutMs must be from 1000 to 60000");
  if (!Array.isArray(d.dataSources) || d.dataSources.length === 0 || d.dataSources.some((x) => typeof x !== "string" || x.trim() === "")) problems.push("dataSources must list at least one source, in words");
  if (!isObjectSchema(d.options)) problems.push("options must be a plain z.object({...}) (no refine or transform around it)");
  if (d.resources !== undefined && !isObjectSchema(d.resources)) problems.push("resources must be a plain z.object({...})");
  if (typeof d.run !== "function") problems.push("run must be a function");
  if (d.check !== undefined && typeof d.check !== "function") problems.push("check must be a function");
  if (d.legacyFlag !== undefined && (typeof d.legacyFlag !== "string" || !/^FEATURE_[A-Z0-9_]{2,60}$/.test(d.legacyFlag))) problems.push("legacyFlag must look like FEATURE_SOMETHING");
  if (d.freeTextKeys !== undefined && (!Array.isArray(d.freeTextKeys) || d.freeTextKeys.some((k) => typeof k !== "string"))) problems.push("freeTextKeys must be a list of output keys");
  const perms = permissionsSchema.safeParse(d.permissions ?? {});
  if (!perms.success) problems.push(...perms.error.issues.map((i) => `permissions.${i.path.join(".")}: ${i.message}`));
  const secrets = normalizeSecrets(d.secrets, perms.success ? perms.data : undefined, problems);

  // commands: the multi form, or the single form's one command "default"
  const multi = d.commands !== undefined;
  if (multi && (d.input !== undefined || d.output !== undefined || d.display !== undefined)) problems.push("an agent with commands declares input, output and display inside each command, not at the top");
  const rawCommands: Record<string, CommandInput> = multi ? d.commands : { default: { description: d.description, input: d.input, output: d.output, display: d.display } };
  const names = typeof rawCommands === "object" && rawCommands !== null ? Object.keys(rawCommands) : [];
  if (names.length === 0) problems.push("an agent needs at least one command");
  if (names.length > MAX_COMMANDS) problems.push(`an agent has at most ${MAX_COMMANDS} commands`);
  const commands: Record<string, CommandSpec> = {};
  for (const name of names) {
    const c = rawCommands[name]!;
    const where = `commands.${name}`;
    if (multi && (!KEBAB.test(name) || name.length > 30)) problems.push(`${where}: a command name is kebab-case, up to 30 characters`);
    if (typeof c?.description !== "string" || c.description.trim().length < 5 || c.description.length > 400) problems.push(`${where}: description must be 5 to 400 characters`);
    if (!isObjectSchema(c?.input)) problems.push(`${where}: input must be a plain z.object({...})`);
    if (!isSchema(c?.output)) problems.push(`${where}: output must be a zod schema`);
    const display = displayListSchema.safeParse(c?.display);
    if (!display.success) problems.push(...display.error.issues.map((i) => `${where}: display.${i.path.join(".")}: ${i.message}`));
    const price = priceOf(c?.defaultPrice, defaultPriceRaw, `${where}: defaultPrice`, problems);
    if (display.success && isObjectSchema(c?.input) && isSchema(c?.output)) commands[name] = { name, description: c.description, input: c.input, output: c.output, display: asDisplayList(c.display), defaultPriceRaw: price };
  }

  // presets must be settings the agent accepts
  const presets: Preset[] = [];
  if (d.presets !== undefined) {
    if (!Array.isArray(d.presets) || d.presets.length > MAX_PRESETS) problems.push(`presets must be a list of at most ${MAX_PRESETS}`);
    else {
      const seen = new Set<string>();
      for (const p of d.presets) {
        const where = `presets.${p?.id ?? "?"}`;
        if (typeof p?.id !== "string" || !KEBAB.test(p.id)) problems.push(`${where}: id must be kebab-case`);
        else if (seen.has(p.id)) problems.push(`${where}: id is used twice`);
        else seen.add(p.id);
        if (typeof p?.name !== "string" || p.name.trim().length < 2 || p.name.length > 40) problems.push(`${where}: name must be 2 to 40 characters`);
        if (typeof p?.description !== "string" || p.description.trim().length < 5 || p.description.length > 200) problems.push(`${where}: description must be 5 to 200 characters`);
        if (isObjectSchema(d.options)) {
          const o = d.options.safeParse(p?.options ?? {});
          if (!o.success) problems.push(`${where}: options: ${firstIssue(o.error)}`);
        }
        const resourcesSchema = isObjectSchema(d.resources) ? d.resources : z.object({});
        const r = resourcesSchema.safeParse(p?.resources ?? {});
        if (!r.success) problems.push(`${where}: resources: ${firstIssue(r.error)}`);
        const pr = promptSchema.partial().safeParse(p?.prompt ?? {});
        if (!pr.success) problems.push(`${where}: prompt: ${firstIssue(pr.error)}`);
        if (p?.ai !== undefined && !aiChoiceSchema.safeParse(p.ai).success) problems.push(`${where}: ai must be { tier: "fast" | "default" | "best" }`);
        if ((p?.prompt !== undefined || p?.ai !== undefined) && perms.success && !perms.data.llm) problems.push(`${where}: prompt and ai only apply to an agent with permissions.llm`);
        presets.push({ ...p, options: p?.options ?? {}, resources: p?.resources ?? {} });
      }
    }
  }

  if (problems.length > 0 || !perms.success) throw new InvalidAgentError(String(d?.id ?? "?"), problems);

  const only = Object.keys(commands).length === 1 ? Object.keys(commands)[0]! : null;
  const check = d.check as ((...args: unknown[]) => string | null) | undefined;
  const run = d.run as (...args: unknown[]) => Promise<unknown>;
  return Object.freeze({
    [AGENT_MARK]: true as const,
    sdkVersion: SDK_VERSION,
    id: d.id,
    name: d.name,
    description: d.description,
    category: d.category,
    version: d.version,
    defaultPriceRaw,
    cacheTtl,
    timeoutMs: d.timeoutMs,
    dataSources: [...d.dataSources],
    permissions: perms.data,
    options: d.options,
    resources: d.resources ?? z.object({}),
    commands,
    defaultCommand: only,
    presets,
    secrets,
    freeTextKeys: [...(d.freeTextKeys ?? [])],
    ...(d.legacyFlag ? { legacyFlag: d.legacyFlag } : {}),
    check: check ? (multi ? (command: string, input: unknown, settings: AgentSettings) => check(command, input, settings) : (_command: string, input: unknown, settings: AgentSettings) => check(input, settings)) : undefined,
    run: multi ? (ctx: AgentContext<any, any>, command: string, input: unknown) => run(ctx, command, input) : (ctx: AgentContext<any, any>, _command: string, input: unknown) => run(ctx, input),
  } as AgentDefinition);
}

export const isAgentDefinition = (v: unknown): v is AgentDefinition => typeof v === "object" && v !== null && (v as Record<symbol, unknown>)[AGENT_MARK] === true;
