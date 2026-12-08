import { defineAgent, s, z } from "@ownflow/agent-sdk";

/**
 * __NAME__ (__ID__): a starter. It counts the words, characters and lines of a text, reads nothing from the outside, and shows every part of an agent:
 * identity and price, what the caller sends (`input`), what the owner can tune (`options`), what it returns (`output`) and how that is shown (`display`).
 * Besides `options` an agent may declare `resources` (the owner's own data: s.glossary, s.tokenList, s.urlList, s.longText), several `commands`, and `presets`;
 * the platform adds General, Pricing and Status for every instance, and AI Model + Prompt when the agent declares `permissions.llm`. See the README of this repository.
 *
 * To reach the outside declare it in `permissions` and use `ctx` (nothing else is reachable):
 *   permissions: { rpc: [8453] }                          ->  const client = ctx.rpc(8453);  await client.getBalance({ address })
 *   permissions: { fetch: ["api.example.com"] }           ->  const page = await ctx.fetch("https://api.example.com/data", { accept: "json" })
 *   permissions: { llm: { maxInputChars: 4000 } }         ->  const answer = await ctx.llm.complete({ user: "..." })
 * Data only: no advice, no predictions, no "good trade" wording (the platform checks every answer and fails the run that breaks it).
 */
export default defineAgent({
  id: "__ID__",
  name: "__NAME__",
  description: "Counts the words, characters and lines of a text. Replace this with one or two sentences about what your agent reports. Data only.",
  category: "utility",
  version: "0.1.0",
  defaultPrice: "0.005",
  cacheTtl: { default: 30, min: 0, max: 300 },
  timeoutMs: 15_000,
  dataSources: ["The text you send (this starter reads nothing else)"],
  permissions: {},
  options: z.object({
    countBlankLines: s.boolean({ label: "Count blank lines", help: "Include empty lines in the line count.", default: false }),
  }),
  input: z.object({
    text: s.text({ label: "Text", help: "The text to count.", min: 1, max: 5_000 }),
  }),
  output: z.object({
    words: z.number(),
    characters: z.number(),
    lines: z.number(),
  }),
  display: { type: "keyValue", items: [{ label: "Words", path: "words", format: "number" }, { label: "Characters", path: "characters", format: "number" }, { label: "Lines", path: "lines", format: "number" }] },
  async run(ctx, input) {
    const lines = input.text.split(/\r?\n/);
    return {
      words: input.text.split(/\s+/).filter(Boolean).length,
      characters: input.text.length,
      lines: ctx.options.countBlankLines ? lines.length : lines.filter((l: string) => l.trim() !== "").length,
    };
  },
});
