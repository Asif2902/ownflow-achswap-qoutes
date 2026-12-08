import { describe, expect, it } from "vitest";
import { executeAgent, type Backend, type FetchResult, type Json, type LlmResult, type Op } from "@ownflow/agent-sdk";
import agent from "../agent.js";

const NOW = new Date("2027-01-15T08:00:00.000Z");
const HTML = "<h1>Hi</h1><p>Body text.</p>";

/** A scripted web: every fetch answers `page` (or fails), and every model call goes to `llm`. The platform's own safe-fetch rules are tested with the platform. */
function web(page: Partial<FetchResult> | Error | ((url: string) => Partial<FetchResult>), seen: string[] = [], llm?: (op: Extract<Op, { op: "llm.complete" }>) => LlmResult): Backend {
  return {
    async call(op: Op): Promise<Json> {
      if (op.op === "fetch") {
        seen.push(op.url);
        const p = typeof page === "function" ? page(op.url) : page;
        if (p instanceof Error) throw p;
        return { status: 200, finalUrl: op.url, contentType: "text/html", truncated: false, text: HTML, ...p } as unknown as Json;
      }
      if (op.op === "llm.complete" && llm) return llm(op) as unknown as Json;
      throw new Error(`not scripted: ${op.op}`);
    },
  };
}
const run = (url: unknown, options: Record<string, unknown> = {}, backend: Backend = web({})) => executeAgent(agent, { url }, { settings: { options }, backend, now: () => NOW });
const out = async (url: string, options: Record<string, unknown> = {}, backend?: Backend) => {
  const r = await run(url, options, backend);
  if (!r.ok) throw new Error(`expected an answer: ${r.reason}`);
  return r.output as any;
};

describe("Web to Clean Markdown", () => {
  it("checks the address BEFORE payment: only https pages, no user name or password", async () => {
    for (const bad of ["http://example.com/", "ftp://x.y/", "nope", "", "https://user:pass@example.com/"]) expect(await run(bad), String(bad)).toMatchObject({ ok: false });
    expect(await run("http://example.com/")).toMatchObject({ ok: false, kind: "refused", reason: expect.stringContaining("https") });
    expect((await out("https://example.com/a?b=1#frag")).url).toBe("https://example.com/a?b=1"); // the fragment is not part of the request
  });

  it("validates the owner's settings strictly", () => {
    expect(agent.options.parse({})).toEqual({ maxChars: 20_000, includeLinks: true, format: "markdown", drop: [], allowedDomains: [], analyze: false, returnPage: true });
    for (const bad of [{ maxChars: 10 }, { maxChars: 1e9 }, { includeLinks: "maybe" }, { format: "html" }, { drop: ["ads"] }]) expect(agent.options.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it("returns the page as Markdown, labelled third-party, with no model and a timestamp", async () => {
    const seen: string[] = [];
    const o = await out("https://example.com/p", {}, web({}, seen));
    expect(o).toMatchObject({ url: "https://example.com/p", markdown: "# Hi\n\nBody text.", truncated: false, source: expect.stringContaining("third-party"), asOf: "2027-01-15T08:00:00.000Z" });
    expect(o.analysis).toBeUndefined();
    expect(seen).toEqual(["https://example.com/p"]);
  });

  it("plain text and Markdown pages pass through; JSON and binary are not web pages", async () => {
    expect((await out("https://example.com/r", {}, web({ contentType: "text/markdown", text: "# Doc\r\n\r\ntext" }))).markdown).toBe("# Doc\n\ntext");
    expect(await run("https://example.com/a", {}, web({ contentType: "application/json", text: "{}" }))).toMatchObject({ ok: false });
  });

  it("long pages are cut and marked", async () => {
    const o = await out("https://example.com/l", { maxChars: 1_000 }, web({ text: "<p>" + "word ".repeat(2_000) + "</p>" }));
    expect(o.truncated).toBe(true);
    expect(o.markdown.length).toBeLessThanOrEqual(1_000);
  });

  it("fails (so nobody is charged) on an error status, an empty page, a blocked fetch or a transport error", async () => {
    expect(await run("https://example.com/x", {}, web({ status: 404 }))).toMatchObject({ ok: false });
    expect(await run("https://example.com/x", {}, web({ text: "<script>only()</script>" }))).toMatchObject({ ok: false, publicReason: expect.stringContaining("no readable text") });
    expect(await run("https://example.com/x", {}, web(new Error("ECONNRESET")))).toMatchObject({ ok: false });
  });

  describe("the owner's options", () => {
    const html = "<main><h1>Title</h1><p>" + "Intro text. ".repeat(40) + '</p><table><tr><td>cell</td></tr></table><pre>code line</pre><blockquote><p>quoted words</p></blockquote><p><img alt="A chart" src="x.png"> <a href="/more">more</a></p></main>';

    it("drops the kinds of content the owner chose, and only those", async () => {
      const all = (await out("https://example.com/p", {}, web({ text: html }))).markdown as string;
      for (const kept of ["cell", "code line", "quoted words", "A chart"]) expect(all).toContain(kept);
      const cut = (await out("https://example.com/p", { drop: ["tables", "code", "quotes", "images"] }, web({ text: html }))).markdown as string;
      for (const gone of ["cell", "code line", "quoted words", "A chart"]) expect(cut, gone).not.toContain(gone);
      expect(cut).toContain("Intro text.");
      expect(cut).toContain("[more](https://example.com/more)");
    });

    it("plain format has no Markdown symbols", async () => {
      const text = (await out("https://example.com/p", { format: "plain", includeLinks: true }, web({ text: html }))).markdown as string;
      expect(text).toContain("Title");
      expect(text).toContain("more");
      expect(text).not.toMatch(/[#*`]|\]\(|^>/m);
    });

    it("an owner who allows only some sites: other pages are refused BEFORE payment, and so is a redirect to another site", async () => {
      const options = { allowedDomains: ["Example.COM", "docs.test.org"] };
      expect(agent.options.safeParse(options).success).toBe(true); // any case is accepted; the agent compares in lower case
      const seen: string[] = [];
      for (const url of ["https://example.com/a", "https://sub.example.com/a", "https://docs.test.org/a"]) expect((await run(url, options, web({}, seen))).ok, url).toBe(true);
      seen.length = 0;
      for (const url of ["https://evil.com/a", "https://notexample.com/a", "https://example.com.evil.com/a", "https://test.org/a"]) {
        expect(await run(url, options, web({}, seen)), url).toMatchObject({ ok: false, kind: "refused", reason: expect.stringContaining("only fetches pages from") });
      }
      expect(seen).toHaveLength(0); // never even requested
      // a page on an allowed site that redirects elsewhere
      const redirect = web((url) => ({ finalUrl: url.includes("example.com") ? "https://other.org/x" : url }));
      expect(await run("https://example.com/p", { allowedDomains: ["example.com"] }, redirect)).toMatchObject({ ok: false, publicReason: expect.stringContaining("redirected") });
    });

    it("domains in the settings must be plain host names", () => {
      for (const bad of ["https://example.com", "example.com/path", "localhost", "a b.com", "-x.com"]) expect(agent.options.safeParse({ allowedDomains: [bad] }).success, bad).toBe(false);
      expect(agent.options.safeParse({ allowedDomains: Array.from({ length: 21 }, (_, i) => `d${i}.com`) }).success).toBe(false);
    });
  });

  describe("the AI step", () => {
    const llm = (seen: { system?: string; user: string }[]) => (op: Extract<Op, { op: "llm.complete" }>): LlmResult => {
      seen.push({ system: op.system, user: op.user });
      return { text: "The page lists a product.", inputTokens: 100, outputTokens: 20, droppedSentences: 1, model: "mock-small" };
    };

    it("works on the page text, which is data in the user message and never in the instructions, and can replace the page text in the answer", async () => {
      const seen: { system?: string; user: string }[] = [];
      const backend = web({ text: "<main><p>" + "Intro text. ".repeat(40) + "</p></main>" }, [], llm(seen));
      const o = await out("https://example.com/p", { analyze: true, returnPage: false }, backend);
      expect(o).toMatchObject({ analysis: "The page lists a product.", analysisModel: "mock-small" });
      expect(o.markdown).toBeUndefined();
      expect(seen[0]!.user).toContain("Intro text.");
      expect(seen[0]!.system ?? "").not.toContain("Intro text.");
    });

    it("is off by default (no model is asked), and a page longer than the model's input is cut for the model only", async () => {
      const seen: { system?: string; user: string }[] = [];
      const plain = await out("https://example.com/p", {}, web({}, [], llm(seen)));
      expect(plain.analysis).toBeUndefined();
      expect(seen).toHaveLength(0);
      const big = web({ text: "<p>" + "word ".repeat(10_000) + "</p>" }, [], llm(seen));
      const o = await out("https://example.com/p", { analyze: true, maxChars: 100_000 }, big);
      expect(o.markdown.length).toBeGreaterThan(12_000); // the caller still gets the whole page
      expect(seen[0]!.user.length).toBeLessThanOrEqual(12_000 + 200); // the model only gets what fits
    });

    it("declares an optional model whose input is bigger than a caller's 2,000 characters", () => {
      expect(agent.permissions.llm).toMatchObject({ maxInputChars: expect.any(Number) });
      expect((agent.permissions.llm as { maxInputChars: number }).maxInputChars).toBeGreaterThanOrEqual(12_000);
      expect((agent.permissions.llm as { required?: boolean }).required).toBeFalsy();
    });
  });
});
