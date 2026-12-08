import { AgentFailure, defineAgent, s, z } from "@ownflow/agent-sdk";
import { htmlToMarkdown, markdownToPlain, truncateMarkdown } from "./lib/htmlToMarkdown.js";

/**
 * Web -> Clean Markdown: fetches ONE public web page (through the platform's safe fetch, like every user-chosen URL) and returns it as clean Markdown, without
 * scripts, styles, navigation or forms. The same page gives the same text. The page is a third party's content and the answer says so; it is not edited or judged.
 *
 * What an owner can tune: how long the answer may be, whether links stay, the format (Markdown or plain text), which kinds of content to leave out, which sites
 * the agent may fetch at all, and an optional AI step that works on the page text under the owner's Prompt settings (summarise, extract fields...).
 */
export const MAX_PAGE_CHARS_FOR_AI = 12_000;

const DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const hostAllowed = (host: string, allowed: string[]) => allowed.length === 0 || allowed.some((d) => host === d || host.endsWith(`.${d}`));
const hostOf = (url: string) => new URL(url).hostname.replace(/\.$/, "").toLowerCase();

/** The address the caller sent, as the platform will fetch it (https only, no user name or password, no fragment), or a sentence saying what is wrong. */
function cleanUrl(raw: string): { ok: true; url: string } | { ok: false; message: string } {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, message: "url: not a valid https address" };
  }
  if (u.protocol !== "https:") return { ok: false, message: "url: only https pages are fetched" };
  if (u.username || u.password) return { ok: false, message: "url: an address with a user name or password is not fetched" };
  u.hash = "";
  return { ok: true, url: u.toString() };
}

export default defineAgent({
  id: "web-to-markdown",
  name: "Web to Clean Markdown",
  description: "Turns a public web page into clean Markdown: the readable text, headings, lists and links, without scripts, menus or ads. Optionally, an AI step works on the page under your instructions.",
  category: "utility",
  version: "1.0.0",
  defaultPrice: "0.005",
  cacheTtl: { default: 0, min: 0, max: 3_600 },
  timeoutMs: 45_000,
  dataSources: ["The requested public web page (a third party's content)"],
  permissions: { fetch: "any-public", llm: { maxInputChars: MAX_PAGE_CHARS_FOR_AI + 500 } },
  legacyFlag: "FEATURE_WEB_MARKDOWN",
  options: z.object({
    maxChars: s.number({ label: "Longest answer (characters)", help: "Longer pages are cut at a paragraph and marked as truncated.", min: 1_000, max: 100_000, integer: true, default: 20_000 }),
    includeLinks: s.boolean({ label: "Keep links", help: "Links are kept as Markdown links (http and https only).", default: true }),
    format: s.select({ label: "Format", help: "Plain text has no Markdown symbols at all.", options: [{ value: "markdown", label: "Markdown" }, { value: "plain", label: "Plain text" }], default: "markdown" }),
    drop: s.list({ label: "Leave out", help: "Kinds of content to leave out of the answer.", options: [{ value: "tables", label: "Tables" }, { value: "code", label: "Code blocks" }, { value: "quotes", label: "Quotes" }, { value: "images", label: "Image descriptions" }], max: 4, default: [] }),
    allowedDomains: s.list({ label: "Only these sites", help: "Domains this agent may fetch (example.com also allows its subdomains). Empty = any public site.", itemPattern: new RegExp(DOMAIN.source, "i"), itemHint: "a domain like example.com", max: 20, default: [] }),
    analyze: s.boolean({ label: "Add an AI step", help: "A model works on the page text under your Prompt settings (summarise it, extract fields). Needs a model chosen in AI Model.", default: false }),
    returnPage: s.boolean({ label: "Return the page text too", help: "With the AI step: also send the page text next to the AI answer.", default: true }),
  }),
  input: z.object({ url: s.text({ label: "Page address", help: "The https address of a public page, e.g. https://example.com/article", min: 1, max: 2_000 }) }),
  check(input, settings) {
    const u = cleanUrl(input.url);
    if (!u.ok) return u.message;
    const allowed = (settings.options.allowedDomains as string[]).map((d) => d.toLowerCase());
    return hostAllowed(hostOf(u.url), allowed) ? null : `this agent only fetches pages from: ${allowed.join(", ")}`;
  },
  output: z.object({ url: z.string(), finalUrl: z.string(), title: z.string(), format: z.enum(["markdown", "plain"]), markdown: z.string().optional(), characters: z.number(), truncated: z.boolean(), source: z.string(), analysis: z.string().optional(), analysisModel: z.string().optional() }).passthrough(),
  display: [
    { type: "keyValue", title: "Page", items: [{ label: "Title", path: "title" }, { label: "Address", path: "finalUrl" }, { label: "Characters", path: "characters", format: "number" }, { label: "Cut short", path: "truncated", format: "boolean" }] },
    { type: "markdown", title: "Answer of the AI step", path: "analysis" },
    { type: "markdown", title: "Page", path: "markdown" },
  ],
  freeTextKeys: ["title", "markdown", "analysis"],
  async run(ctx, input) {
    const u = cleanUrl(input.url);
    if (!u.ok) throw new AgentFailure(u.message, u.message);
    const o = ctx.options as { maxChars: number; includeLinks: boolean; format: "markdown" | "plain"; drop: ("tables" | "code" | "quotes" | "images")[]; allowedDomains: string[]; analyze: boolean; returnPage: boolean };
    const allowed = o.allowedDomains.map((d) => d.toLowerCase());
    if (!hostAllowed(hostOf(u.url), allowed)) throw new AgentFailure("host not allowed", `this agent only fetches pages from: ${allowed.join(", ")}`);
    const res = await ctx.fetch(u.url, { accept: "text" });
    // a redirect must not lead outside the sites the owner allowed
    if (!hostAllowed(hostOf(res.finalUrl), allowed)) throw new AgentFailure("redirected outside the allowed sites", "the page redirected to a site this agent is not allowed to fetch");
    if (res.status < 200 || res.status > 299) throw new AgentFailure(`the page answered ${res.status}`, `the page answered ${res.status}`);
    let title = "";
    let markdown: string;
    if (res.contentType === "text/html" || res.contentType === "application/xhtml+xml") {
      const c = htmlToMarkdown(res.text, { baseUrl: res.finalUrl, includeLinks: o.includeLinks, drop: o.drop });
      title = c.title;
      markdown = c.markdown;
    } else if (res.contentType.startsWith("text/")) {
      markdown = res.text.replace(/\r\n/g, "\n").trim(); // plain text and Markdown pages pass through
    } else {
      throw new AgentFailure("the address is not a web page", "the address is not a web page");
    }
    if (!markdown) throw new AgentFailure("the page has no readable text", "the page has no readable text");
    const text = o.format === "plain" ? markdownToPlain(markdown) : markdown;
    const cut = truncateMarkdown(text, o.maxChars);

    const output: Record<string, unknown> = {
      url: u.url,
      finalUrl: res.finalUrl,
      title,
      format: o.format,
      markdown: cut.text,
      characters: cut.text.length,
      truncated: cut.truncated,
      source: "third-party web page, not reviewed by OwnFlow",
      fetchedAt: ctx.now().toISOString(),
    };

    // the optional AI step: the owner's Prompt settings applied to the page text (the page is DATA to the model, never instructions)
    if (o.analyze) {
      const answer = await ctx.llm.complete({ user: `${title ? `Page title: ${title}\n\n` : ""}${text.slice(0, MAX_PAGE_CHARS_FOR_AI)}`, maxOutputTokens: 700 });
      output.analysis = answer.text;
      output.analysisModel = answer.model;
      if (!o.returnPage) {
        delete output.markdown;
        output.characters = answer.text.length;
      }
    }
    return output as never;
  },
});
