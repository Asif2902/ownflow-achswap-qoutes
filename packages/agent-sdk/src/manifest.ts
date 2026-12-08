import type { ZodTypeAny } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { AI_TIERS, ICONS, PROMPT_LENGTHS, PROMPT_LIMITS, PROMPT_STYLES, STANDARD_LIMITS, TIER_LABELS, type Tier } from "./ai.js";
import type { AgentDefinition, CacheTtl, Preset } from "./defineAgent.js";
import { displayPaths, type Display } from "./display.js";
import { describePermissions, hostAllowed, type Permissions } from "./permissions.js";
import { MAX_RESOURCES_BYTES, readUi } from "./settings.js";
import type { SecretSpec } from "./secrets.js";

/**
 * The manifest: everything the platform and the web app need to list, price, configure and show an agent, GENERATED from `defineAgent` (zod -> JSON Schema).
 * It is plain JSON, never hand-written, and it carries no code. Fields starting with `x-` are the SDK's own: `x-label`, `x-help`, `x-options`, `x-kind`, `x-max`
 * come from the `s.*` helpers, and are what the generated settings page is built from.
 */
export interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  default?: unknown;
  description?: string;
  minimum?: number;
  maximum?: number;
  anyOf?: JsonSchema[];
  [key: string]: unknown;
}

export interface ManifestCommand {
  name: string;
  description: string;
  defaultPriceRaw: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  display: Display[];
}

export interface Manifest {
  manifestVersion: 2;
  sdkVersion: string;
  id: string;
  version: string;
  name: string;
  description: string;
  category: string;
  /** The default command's price. */
  defaultPriceRaw: string;
  /** The freshness the owner may choose within. */
  cacheTtl: CacheTtl;
  timeoutMs: number;
  dataSources: string[];
  permissions: Permissions;
  /** The permissions in words, for the gallery badges. */
  permissionBadges: string[];
  usesLlm: boolean;
  llmRequired: boolean;
  maxLlmInputChars: number | null;
  /** The agent's own knobs (the Options tab). */
  options: JsonSchema;
  /** The owner's data (the Resources tab); each field's `x-kind` picks its editor. */
  resources: JsonSchema;
  maxResourcesBytes: number;
  commands: ManifestCommand[];
  /** The command `/a/:slug` runs, or null when there are several. */
  defaultCommand: string | null;
  presets: Preset[];
  /** The keys the owner must type in (the Secrets group). Names and where they go, never a value. */
  secrets: SecretSpec[];
  /** The AI Model and Prompt groups: present only for an agent with `permissions.llm`. */
  ai: {
    tiers: { id: Tier; label: string; help: string }[];
    prompt: { styles: readonly string[]; lengths: readonly string[]; limits: typeof PROMPT_LIMITS };
  } | null;
  /** The limits of the groups every instance has (General, Pricing, Status). */
  standard: { icons: readonly string[]; tagsMax: number; tagMax: number; nameMax: number; descriptionMax: number; dailyCapMax: number };
  freeTextKeys: string[];
  /** The environment flag that switches the agent on. */
  flag: string;
  /** An older flag name that also switches it on. */
  legacyFlag: string | null;
  /** Set by the build from the agent's folder. */
  readme: string;
  icon: string;
  contentHash: string;
}

/** What the build knows about an agent that its definition does not. */
export interface ManifestExtras {
  readme: string;
  icon: string;
  contentHash: string;
  flag: string;
}

/** `FEATURE_AGENT_POOL_INSPECTOR` for `pool-inspector`. */
export const flagFor = (id: string) => `FEATURE_AGENT_${id.toUpperCase().replace(/-/g, "_")}`;

/** Replaces the label/help hidden by `s.*` with `x-label` / `x-help` (and the rest of the form hints), everywhere in the schema. */
function finalize(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(finalize);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) if (k !== "$schema") out[k] = finalize(v);
  const ui = readUi(typeof out.description === "string" ? out.description : undefined);
  if (ui) {
    out["x-label"] = ui.label;
    out["x-help"] = ui.help;
    if (ui.options) out["x-options"] = ui.options;
    if (ui.kind) out["x-kind"] = ui.kind;
    if (ui.max !== undefined) out["x-max"] = ui.max;
    out.description = ui.help;
  }
  return out;
}

/** zod -> JSON Schema (the INPUT side of preprocess/transform, so a coerced field is described as what a caller sends). */
export function toJsonSchema(schema: ZodTypeAny): JsonSchema {
  return finalize(zodToJsonSchema(schema, { target: "jsonSchema7", $refStrategy: "none", effectStrategy: "input", pipeStrategy: "input" })) as JsonSchema;
}

/** Walks a dotted path through a JSON Schema ("pool.feeTier"); arrays are entered through `items`. */
export function schemaAtPath(schema: JsonSchema, path: string): JsonSchema | undefined {
  let node: JsonSchema | undefined = schema;
  for (const part of path.split(".")) {
    if (!node) return undefined;
    while (node && node.type === "array" && node.items && !node.properties) node = node.items;
    const next: JsonSchema | undefined = node.properties?.[part] ?? node.anyOf?.map((a) => a.properties?.[part]).find(Boolean);
    node = next;
  }
  return node;
}

/** The display paths that do not exist in the output schema (empty = fine). `rows` of a table must be an array; its columns are keys of a row. */
export function displayProblems(display: Display[], output: JsonSchema): string[] {
  const out: string[] = [];
  for (const d of display) {
    for (const p of displayPaths(d)) if (!schemaAtPath(output, p)) out.push(`display ${d.type}: "${p}" is not in the output schema`);
    if (d.type === "table") {
      const rows = schemaAtPath(output, d.rows);
      if (rows && rows.type !== "array") out.push(`display table: "${d.rows}" is not an array`);
      const row = rows?.items;
      if (row) for (const c of d.columns) if (!schemaAtPath(row, c.key)) out.push(`display table: column "${c.key}" is not in the rows of "${d.rows}"`);
    }
  }
  return out;
}

/** The URLs whose host the agent did not declare in `permissions.fetch` (empty = every URL is allowed). Used when an owner saves a `urlList`, and for presets. */
export function urlsOutsidePermissions(urls: string[], permissions: Permissions): string[] {
  return urls.filter((u) => {
    try {
      return !hostAllowed(new URL(u).hostname, permissions.fetch);
    } catch {
      return true;
    }
  });
}

/** The resource fields of the agent by editor kind: { sites: "urlList", tokens: "tokenList", ... } (what the platform needs to validate the owner's data). */
export function resourceKinds(resources: JsonSchema): Record<string, string> {
  return Object.fromEntries(Object.entries(resources.properties ?? {}).map(([k, p]) => [k, typeof p["x-kind"] === "string" ? (p["x-kind"] as string) : "text"]));
}

export function toManifest(agent: AgentDefinition, extras: ManifestExtras): Manifest {
  const llm = agent.permissions.llm;
  return {
    manifestVersion: 2,
    sdkVersion: agent.sdkVersion,
    id: agent.id,
    version: agent.version,
    name: agent.name,
    description: agent.description,
    category: agent.category,
    defaultPriceRaw: agent.defaultPriceRaw.toString(),
    cacheTtl: { ...agent.cacheTtl },
    timeoutMs: agent.timeoutMs,
    dataSources: [...agent.dataSources],
    permissions: agent.permissions,
    permissionBadges: describePermissions(agent.permissions),
    usesLlm: llm !== false,
    llmRequired: llm !== false && llm.required === true,
    maxLlmInputChars: llm === false ? null : llm.maxInputChars,
    options: toJsonSchema(agent.options),
    resources: toJsonSchema(agent.resources),
    maxResourcesBytes: MAX_RESOURCES_BYTES,
    commands: Object.values(agent.commands).map((c) => ({
      name: c.name,
      description: c.description,
      defaultPriceRaw: c.defaultPriceRaw.toString(),
      inputSchema: toJsonSchema(c.input),
      outputSchema: toJsonSchema(c.output),
      display: c.display,
    })),
    defaultCommand: agent.defaultCommand,
    presets: agent.presets,
    secrets: agent.secrets.map((x) => ({ ...x, hosts: [...x.hosts] })),
    ai: llm === false ? null : { tiers: AI_TIERS.map((id) => ({ id, ...TIER_LABELS[id] })), prompt: { styles: PROMPT_STYLES, lengths: PROMPT_LENGTHS, limits: PROMPT_LIMITS } },
    standard: { icons: ICONS, ...STANDARD_LIMITS },
    freeTextKeys: [...agent.freeTextKeys],
    flag: extras.flag,
    legacyFlag: agent.legacyFlag ?? null,
    readme: extras.readme,
    icon: extras.icon,
    contentHash: extras.contentHash,
  };
}
