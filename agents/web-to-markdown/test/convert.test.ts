import { describe, expect, it } from "vitest";
import { decodeEntities, htmlToMarkdown, truncateMarkdown } from "../lib/htmlToMarkdown.js";

const md = (html: string, includeLinks = true, baseUrl = "https://example.com/dir/page") => htmlToMarkdown(html, { baseUrl, includeLinks }).markdown;

describe("htmlToMarkdown", () => {
  it("headings, paragraphs, emphasis and inline code", () => {
    expect(md("<h1>Title</h1><p>Some <strong>bold</strong> and <em>italic</em> and <code>code()</code>.</p><h2>Part</h2><p>Next.</p>")).toBe(
      "# Title\n\nSome **bold** and _italic_ and `code()`.\n\n## Part\n\nNext.",
    );
  });

  it("lists, ordered lists and nesting", () => {
    expect(md("<ul><li>one</li><li>two<ul><li>inner</li></ul></li></ul><ol><li>a</li><li>b</li></ol>")).toBe("- one\n- two\n  - inner\n\n1. a\n2. b");
  });

  it("links are resolved against the page and keep only http(s); with links off only the text stays", () => {
    const html = '<p><a href="/abs">abs</a> <a href="rel.html#x">rel</a> <a href="https://other.org/p">full</a> <a href="javascript:alert(1)">js</a> <a href="data:text/html,x">data</a> <a href="mailto:a@b.c">mail</a> <a href="https://u:p@evil.com/">cred</a></p>';
    expect(md(html)).toBe("[abs](https://example.com/abs) [rel](https://example.com/dir/rel.html) [full](https://other.org/p) js data mail cred");
    expect(md(html, false)).toBe("abs rel full js data mail cred");
  });

  it("drops scripts, styles, navigation, forms, frames, comments and hidden templates, with their content", () => {
    const html = `<head><title>T</title><style>p{color:red}</style></head><nav><a href="/">menu</a></nav>
      <script>alert("x")</script><!-- secret comment --><noscript>enable js</noscript><form><input name=q><button>Go</button></form>
      <iframe src="https://evil.example"></iframe><svg><text>vector</text></svg><template><p>tpl</p></template>
      <p>Real text</p><footer>footer links</footer><aside>ads</aside>`;
    const out = md(html);
    expect(out).toBe("Real text");
    for (const bad of ["alert", "color:red", "secret", "enable js", "evil.example", "vector", "tpl", "footer", "ads", "menu"]) expect(out).not.toContain(bad);
  });

  it("prefers <main> or <article> when there is a substantial one", () => {
    const body = "Article text. ".repeat(40);
    expect(md(`<div>Sidebar noise</div><main><p>${body}</p></main><div>More noise</div>`)).not.toContain("noise");
    expect(md("<div>Sidebar</div><main><p>tiny</p></main>")).toContain("Sidebar"); // a tiny main is not trusted
  });

  it("the title is read from <title>", () => {
    expect(htmlToMarkdown("<html><head><title> My &amp; Page </title></head><body><p>x</p></body></html>", { baseUrl: "https://e.com/", includeLinks: true }).title).toBe("My & Page");
  });

  it("preformatted text keeps its lines, and blockquotes and rules work", () => {
    expect(md("<pre>line 1\n  line 2</pre><blockquote><p>quoted</p></blockquote><hr><p>after</p>")).toBe("```\nline 1\n  line 2\n```\n\n> quoted\n\n---\n\nafter");
  });

  it("simple tables become rows", () => {
    const out = md("<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>");
    expect(out).toContain("| A | B |");
    expect(out).toContain("| 1 | 2 |");
  });

  it("images contribute their alt text only; no HTML ever comes out", () => {
    const out = md('<p><img src="https://x/y.png" alt="A chart"> text <b onclick="evil()">b</b></p><div onmouseover="x">d</div>');
    expect(out).toBe("A chart text **b**\n\nd");
    expect(out).not.toMatch(/<[a-z]/i);
  });

  it("decodes entities and refuses invalid code points", () => {
    expect(decodeEntities("a &amp; b &lt;c&gt; &quot;d&quot; &#65; &#x42; &nbsp;&mdash;")).toBe('a & b <c> "d" A B  —');
    expect(decodeEntities("&#0; &#xD800; &#1114112; &unknownentity;")).toMatch(/^\s+&unknownentity;$/);
    expect(md("<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>")).toBe("<script>alert(1)</script>"); // text stays text; it is data for the caller, not markup we run
  });

  it("survives broken HTML: unclosed tags, stray brackets, quotes in attributes, a missing end", () => {
    expect(md("<p>one<p>two <b>bold <i>both</p>text <3 and a < b <a href='x>y'>link")).toContain("one");
    expect(() => md("<div><div><div>" + "<".repeat(10) + "<a href=\"unterminated")).not.toThrow();
    expect(md("<p>a > b and 1 < 2</p>")).toContain("a > b and 1");
    expect(md('<a href="https://e.com/?a=1>2">x</a>')).toBe("[x](https://e.com/?a=1%3E2)");
  });

  it("hostile pages are converted in linear time", () => {
    const cases: [string, string][] = [
      ["a million open brackets", "<".repeat(1_000_000)],
      ["half a million tiny tags", "<b>".repeat(333_000)],
      ["a deep nest", "<div>".repeat(200_000) + "x"],
      ["many scripts", "<script>x</script>".repeat(50_000) + "<p>end</p>"],
      ["many attributes", `<a ${'a="1" '.repeat(100_000)}>x</a>`],
      ["unterminated everything", '<a href="' + "x".repeat(900_000)],
      ["a long comment-looking run", "<!--" + "-".repeat(900_000)],
      ["entity soup", "&amp;&#x41;&#66;&bogus;".repeat(60_000)],
    ];
    for (const [name, html] of cases) {
      const started = Date.now();
      htmlToMarkdown(html, { baseUrl: "https://e.com/", includeLinks: true });
      expect(Date.now() - started, name).toBeLessThan(2_000);
    }
  });
});

describe("truncateMarkdown", () => {
  it("cuts at a paragraph boundary and says so", () => {
    const text = "para one is here, long enough.\n\npara two is a bit longer than the first one.\n\npara three";
    const r = truncateMarkdown(text, 50);
    expect(r.truncated).toBe(true);
    expect(r.text).toBe("para one is here, long enough.");
    expect(truncateMarkdown("short", 50)).toEqual({ text: "short", truncated: false });
  });
});
