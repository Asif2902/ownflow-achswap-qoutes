import { z } from "zod";

/**
 * The two groups the PLATFORM adds to every agent that declared `permissions.llm` (an agent without it shows neither): which model answers, by TIER, and how it
 * should sound. The agent declares nothing about them; the owner cannot reach past them (the guardrails around the prompt are the platform's, see agent-sdk.md).
 * No owner API keys: the tiers are the platform's own models.
 */
export const AI_TIERS = ["fast", "default", "best"] as const;
export type Tier = (typeof AI_TIERS)[number];
export const tierSchema = z.enum(AI_TIERS);

export const TIER_LABELS: Record<Tier, { label: string; help: string }> = {
  fast: { label: "Fast", help: "The quickest and cheapest model. Good for short, simple answers." },
  default: { label: "Default", help: "A balanced model for most agents." },
  best: { label: "Best", help: "The most capable model. Slower and the most expensive per call." },
};

export const PROMPT_STYLES = ["plain", "formal", "friendly", "technical"] as const;
export const PROMPT_LENGTHS = ["short", "medium", "long"] as const;
export const PROMPT_LIMITS = { persona: 300, focus: 300, extra: 1_500 } as const;

/** How the agent should sound: structured, each part capped. The platform turns it into the owner's part of the prompt. */
export const promptSchema = z
  .object({
    /** Who the agent is ("a careful research assistant for newcomers"). */
    persona: z.string().trim().max(PROMPT_LIMITS.persona).default(""),
    style: z.enum(PROMPT_STYLES).default("plain"),
    /** What to concentrate on ("fees and liquidity first"). */
    focus: z.string().trim().max(PROMPT_LIMITS.focus).default(""),
    length: z.enum(PROMPT_LENGTHS).default("short"),
    /** Anything else, still under the platform's rules. */
    extra: z.string().trim().max(PROMPT_LIMITS.extra).default(""),
  })
  .strict();
export type PromptSettings = z.output<typeof promptSchema>;

/** What an owner picks for the model. The platform turns the tier into a concrete model and stores it with the instance. */
export const aiChoiceSchema = z.object({ tier: tierSchema }).strict();
export type AiChoice = z.output<typeof aiChoiceSchema>;

/** The icons an owner can give an instance (the web app maps each key to its own drawing). */
export const ICONS = ["bot", "chart", "coins", "database", "file", "globe", "language", "layers", "link", "search", "shield", "wallet"] as const;
export type IconKey = (typeof ICONS)[number];

/** The limits of the groups every instance has (the manifest passes them to the generated form). */
export const STANDARD_LIMITS = { tagsMax: 5, tagMax: 20, nameMax: 60, descriptionMax: 400, dailyCapMax: 1_000 } as const;
