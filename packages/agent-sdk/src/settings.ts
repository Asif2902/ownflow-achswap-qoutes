import { secret } from "./secrets.js";
import { getAddress } from "viem";
import { z } from "zod";

/**
 * Field helpers for an agent's `settings` (what its owner tunes) and `input` (what a caller sends). They build plain zod and attach a label and a help text,
 * which the manifest turns into `x-label` / `x-help` in the JSON Schema, so the owner's form and the caller's test form are GENERATED, never hand-built.
 * Inputs arrive as query-string text, so numbers, booleans and lists accept their text forms ("5", "true", "USDC,WETH").
 */
const MARK = "\u0001ui:";

export interface UiText {
  label: string;
  help: string;
  /** The labels of a select's or a list's choices (the schema's enum only has the values). */
  options?: { value: string; label: string }[];
  /** Which editor the generated form uses for a resource (a glossary table, a list of token addresses, a list of URLs, a long text). */
  kind?: "glossary" | "tokenList" | "urlList" | "longText";
  /** The most items (a list) or characters (a long text) the owner may give. */
  max?: number;
}

const tag = (ui: UiText) => MARK + JSON.stringify(ui);

/** The label and help hidden in a description by `s.*`, or undefined for a plain description. */
export function readUi(description: string | undefined): UiText | undefined {
  if (!description?.startsWith(MARK)) return undefined;
  try {
    const v = JSON.parse(description.slice(MARK.length)) as UiText;
    return typeof v.label === "string" && typeof v.help === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}

const text2num = (v: unknown) => (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v)) ? Number(v) : v);
const text2bool = (v: unknown) => (v === "true" || v === "1" ? true : v === "false" || v === "0" ? false : v);
const text2list = (v: unknown) => (typeof v === "string" ? v.split(",").map((x) => x.trim()).filter(Boolean) : v);
/** One item per line (or comma): what a text box gives. */
const text2lines = (v: unknown) => (typeof v === "string" ? v.split(/[\n,]/).map((x) => x.trim()).filter(Boolean) : v);
/** "term = meaning" lines -> pairs. */
const text2pairs = (v: unknown) =>
  typeof v === "string"
    ? v.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
        const i = l.indexOf("=");
        return i < 0 ? { term: l, meaning: "" } : { term: l.slice(0, i).trim(), meaning: l.slice(i + 1).trim() };
      })
    : v;

/** The most an owner's resources of one instance may weigh in total (JSON bytes): a glossary, token lists, URLs and notes together. */
export const MAX_RESOURCES_BYTES = 65_536;
export const MAX_LONG_TEXT = 20_000;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const unique = <T>(items: T[], key: (t: T) => string) => [...new Map(items.map((i) => [key(i), i])).values()];

interface Base<T> extends UiText {
  /** The value used when the field is left out. Without one the field is required. */
  default?: T;
  optional?: boolean;
}

function finish<Z extends z.ZodTypeAny>(schema: Z, o: Base<unknown> & { options?: { value: string; label: string }[]; kind?: UiText["kind"]; max?: number }): z.ZodTypeAny {
  let out: z.ZodTypeAny = schema;
  if (o.default !== undefined) out = out.default(o.default);
  else if (o.optional) out = out.optional();
  return out.describe(tag({ label: o.label, help: o.help, ...(o.options ? { options: o.options.map((x) => ({ value: x.value, label: x.label })) } : {}), ...(o.kind ? { kind: o.kind } : {}), ...(o.max !== undefined ? { max: o.max } : {}) }));
}

export const s = {
  /** A key the agent needs that its owner types in (stored encrypted, never in code): see secrets.ts. Goes in defineAgent({ secrets }), not in options. */
  secret,
  /** Resources (the owner's data): glossary, tokenList, urlList, longText. */
  glossary: (o: Parameters<typeof resource.glossary>[0]) => resource.glossary(o),
  tokenList: (o: Parameters<typeof resource.tokenList>[0]) => resource.tokenList(o),
  urlList: (o: Parameters<typeof resource.urlList>[0]) => resource.urlList(o),
  longText: (o: Parameters<typeof resource.longText>[0]) => resource.longText(o),
  /** A number (a whole number with `integer`); numeric text is accepted. */
  number(o: Base<number> & { min?: number; max?: number; integer?: boolean }) {
    let n = z.number();
    if (o.integer) n = n.int();
    if (o.min !== undefined) n = n.min(o.min);
    if (o.max !== undefined) n = n.max(o.max);
    return finish(z.preprocess(text2num, n), o);
  },
  /** true / false; "true" and "false" are accepted. */
  boolean(o: Base<boolean>) {
    return finish(z.preprocess(text2bool, z.boolean()), o);
  },
  /** Free text, trimmed. */
  text(o: Base<string> & { min?: number; max?: number; pattern?: RegExp; patternHint?: string }) {
    let t = z.string().trim();
    if (o.min !== undefined) t = t.min(o.min);
    if (o.max !== undefined) t = t.max(o.max);
    if (o.pattern) t = t.regex(o.pattern, o.patternHint);
    return finish(t, o);
  },
  /** A 0x address (any case); the agent normalises it with viem's getAddress. */
  address(o: Base<string>) {
    return finish(z.string().trim().regex(/^0x[0-9a-fA-F]{40}$/, "a 0x address (40 hex characters)"), o);
  },
  /** One of a fixed set. */
  select<const T extends readonly [string, ...string[]]>(o: Base<T[number]> & { options: { [K in keyof T]: { value: T[K]; label: string } } }) {
    const values = o.options.map((x) => x.value) as unknown as [string, ...string[]];
    const e = z.enum(values);
    return finish(e, { ...o, options: o.options }) as unknown as z.ZodType<T[number]>;
  },
  /** A list. With `options` it is a choice of several (an array of the fixed set); without, free text items. Comma separated text is accepted. */
  list(o: Base<string[]> & { options?: { value: string; label: string }[]; max?: number; min?: number; itemPattern?: RegExp; itemHint?: string }) {
    let item: z.ZodTypeAny = o.options ? z.enum(o.options.map((x) => x.value) as [string, ...string[]]) : z.string().trim().min(1).max(100);
    if (!o.options && o.itemPattern) item = (item as z.ZodString).regex(o.itemPattern, o.itemHint);
    let arr = z.array(item);
    if (o.min !== undefined) arr = arr.min(o.min);
    arr = arr.max(o.max ?? 20);
    return finish(z.preprocess(text2list, arr), o);
  },
};

/**
 * RESOURCES: the owner's own data an agent works with. Each one is size-capped and validated when the owner saves it, so an agent receives clean data.
 * They are plain zod too: `resources: z.object({ glossary: s.glossary({...}), tokens: s.tokenList({...}) })`.
 */
export const resource = {
  /** Term and meaning pairs ("TVL = total value locked"). Terms are unique (compared without case); text lines "term = meaning" are accepted. */
  glossary(o: Base<{ term: string; meaning: string }[]> & { max?: number }) {
    const max = Math.min(o.max ?? 200, 200);
    const pair = z.object({ term: z.string().trim().min(1, "a term is empty").max(80), meaning: z.string().trim().min(1, "a meaning is empty").max(200) });
    const arr = z.array(pair).max(max).superRefine((items, ctx) => {
      const seen = new Set<string>();
      for (const [i, p] of items.entries()) {
        const k = p.term.toLowerCase();
        if (seen.has(k)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `the term "${p.term}" is listed twice`, path: [i, "term"] });
        seen.add(k);
      }
    });
    return finish(z.preprocess(text2pairs, arr), { ...o, kind: "glossary", max });
  },
  /** Token addresses on Base: 0x, 40 hex characters, checksummed, no duplicates, never the zero address. One per line or comma separated text is accepted. */
  tokenList(o: Base<string[]> & { max?: number }) {
    const max = Math.min(o.max ?? 50, 200);
    const arr = z
      .array(z.string().trim().regex(ADDRESS, "a 0x token address (40 hex characters)").refine((a) => !/^0x0{40}$/i.test(a), "not the zero address"))
      .max(max)
      .transform((items) => unique(items.map((a) => getAddress(a.toLowerCase())), (a) => a));
    return finish(z.preprocess(text2lines, arr), { ...o, kind: "tokenList", max });
  },
  /** https URLs (no password in them), no duplicates. The platform also checks every host against the agent's `permissions.fetch` when the owner saves. */
  urlList(o: Base<string[]> & { max?: number }) {
    const max = Math.min(o.max ?? 20, 100);
    const url = z
      .string()
      .trim()
      .max(300)
      .refine((v) => {
        try {
          const u = new URL(v);
          return u.protocol === "https:" && !u.username && !u.password && u.hostname.includes(".");
        } catch {
          return false;
        }
      }, "an https URL such as https://example.com/page");
    const arr = z.array(url).max(max).transform((items) => unique(items.map((v) => new URL(v).toString()), (v) => v));
    return finish(z.preprocess(text2lines, arr), { ...o, kind: "urlList", max });
  },
  /** A longer free text (notes, background), at most `max` characters (hard cap 20,000). */
  longText(o: Base<string> & { max?: number }) {
    const max = Math.min(o.max ?? 5_000, MAX_LONG_TEXT);
    return finish(z.string().max(max), { ...o, kind: "longText", max });
  },
};

/** The options of a select/list field, kept for the JSON Schema (zod enums already carry their values; this adds the labels). */
export const optionLabels = (options: { value: string; label: string }[]) => Object.fromEntries(options.map((x) => [x.value, x.label]));
