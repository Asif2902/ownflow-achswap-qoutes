import { z } from "zod";

/**
 * How the web app shows an agent's answer, declared by the agent as paths into its own output. The renderers are the platform's (grade, table, keyValue,
 * markdown, json), so an uploaded agent can never ship UI code. `formats` are display hints only.
 */
export const formatSchema = z.enum(["text", "number", "usd", "percent", "address", "date", "boolean"]);
export type Format = z.infer<typeof formatSchema>;

const path = z.string().min(1).max(100).regex(/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/, "a dotted path into the output, like pool.feeTier");

export const displaySchema = z.discriminatedUnion("type", [
  /** A letter grade with an optional score and the list of reasons (each `{ id, severity, reason }`). */
  z.object({ type: z.literal("grade"), grade: path, score: path.optional(), reasons: path.optional(), title: z.string().max(60).optional() }).strict(),
  /** A table: `rows` is an array in the output; each column reads one key of a row. */
  z.object({ type: z.literal("table"), title: z.string().max(60).optional(), rows: path, columns: z.array(z.object({ key: path, label: z.string().min(1).max(40), format: formatSchema.optional() }).strict()).min(1).max(12) }).strict(),
  /** A list of labelled values. */
  z.object({ type: z.literal("keyValue"), title: z.string().max(60).optional(), items: z.array(z.object({ label: z.string().min(1).max(40), path, format: formatSchema.optional() }).strict()).min(1).max(30) }).strict(),
  /** One field rendered as Markdown (sanitised by the web app). */
  z.object({ type: z.literal("markdown"), path, title: z.string().max(60).optional() }).strict(),
  /** The output (or one field of it) as formatted JSON. */
  z.object({ type: z.literal("json"), path: path.optional(), title: z.string().max(60).optional() }).strict(),
]);

export type Display = z.infer<typeof displaySchema>;
export const displayListSchema = z.union([displaySchema, z.array(displaySchema).min(1).max(6)]);

export const asDisplayList = (d: Display | Display[]): Display[] => (Array.isArray(d) ? d : [d]);

/** Every output path a display reads (so the validator can check each exists in the output schema). */
export function displayPaths(d: Display): string[] {
  switch (d.type) {
    case "grade":
      return [d.grade, ...(d.score ? [d.score] : []), ...(d.reasons ? [d.reasons] : [])];
    case "table":
      return [d.rows];
    case "keyValue":
      return d.items.map((i) => i.path);
    case "markdown":
      return [d.path];
    case "json":
      return d.path ? [d.path] : [];
  }
}
