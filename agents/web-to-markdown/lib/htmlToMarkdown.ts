/**
 * A small, dependency-free HTML -> Markdown converter for the Web -> Clean Markdown template.
 * It is a single linear scan (no nested quantifiers, no recursion), because the input is a page somebody else controls: a hostile page
 * can be slow to LOAD but must never be slow to CONVERT. It keeps headings, paragraphs, lists, links, emphasis, code, quotes and simple
 * tables; it drops scripts, styles, navigation, forms, frames and everything that is not text. Output never contains HTML.
 */

const SKIP = new Set(["script", "style", "noscript", "template", "svg", "iframe", "object", "embed", "canvas", "nav", "header", "footer", "aside", "form", "button", "select", "textarea", "dialog", "head"]);
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const BLOCK = new Set(["p", "div", "section", "article", "main", "figure", "figcaption", "details", "summary", "address", "dl", "dt", "dd", "fieldset"]);

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”",
  copy: "©", reg: "®", trade: "™", middot: "·", bull: "•", euro: "€", pound: "£", yen: "¥", deg: "°", times: "×", laquo: "«", raquo: "»",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,8});/g, (m, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code < 32 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return " ";
      return String.fromCodePoint(code);
    }
    return ENTITIES[body] ?? m;
  });
}

interface Attrs {
  [name: string]: string;
}

/** Reads the attributes of a tag body ("a href=... class=..."), tolerating bad quoting. Linear. */
function parseAttrs(src: string): Attrs {
  const attrs: Attrs = {};
  let i = 0;
  const n = src.length;
  while (i < n) {
    while (i < n && /[\s/]/.test(src[i]!)) i++;
    const start = i;
    while (i < n && !/[\s=/>]/.test(src[i]!)) i++;
    const name = src.slice(start, i).toLowerCase();
    while (i < n && /\s/.test(src[i]!)) i++;
    let value = "";
    if (src[i] === "=") {
      i++;
      while (i < n && /\s/.test(src[i]!)) i++;
      const q = src[i];
      if (q === '"' || q === "'") {
        const end = src.indexOf(q, i + 1);
        value = src.slice(i + 1, end === -1 ? n : end);
        i = end === -1 ? n : end + 1;
      } else {
        const s = i;
        while (i < n && !/\s/.test(src[i]!)) i++;
        value = src.slice(s, i);
      }
    }
    if (name && attrs[name] === undefined && Object.keys(attrs).length < 20) attrs[name] = decodeEntities(value);
  }
  return attrs;
}

/** Resolves a link against the page; only http(s) links survive (no javascript:, data:, mailto:, ...). */
function safeHref(href: string | undefined, base: string): string | null {
  if (!href) return null;
  try {
    const u = new URL(href.trim(), base);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (u.username || u.password) return null;
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

export interface ConvertOptions {
  /** The page's own URL, to resolve relative links. */
  baseUrl: string;
  includeLinks: boolean;
  /** Kinds of content to leave out. */
  drop?: ("tables" | "code" | "quotes" | "images")[];
}

const DROP_TAGS: Record<string, string[]> = { tables: ["table"], code: ["pre", "code"], quotes: ["blockquote"], images: [] };

export interface Converted {
  title: string;
  markdown: string;
}

/** The part of the page worth converting: the first <main> or <article> when there is a substantial one, else the whole thing. */
function mainRegion(html: string): string {
  const lower = html.toLowerCase();
  for (const tag of ["main", "article"]) {
    const open = lower.indexOf(`<${tag}`);
    if (open === -1) continue;
    const close = lower.indexOf(`</${tag}>`, open);
    if (close === -1) continue;
    if (close - open > 400) return html.slice(open, close + tag.length + 3);
  }
  return html;
}

export function htmlToMarkdown(html: string, opts: ConvertOptions): Converted {
  let title = "";
  const titleMatch = (() => {
    const lower = html.toLowerCase();
    const a = lower.indexOf("<title");
    if (a === -1) return null;
    const open = lower.indexOf(">", a);
    const close = lower.indexOf("</title>", open);
    return open === -1 || close === -1 ? null : html.slice(open + 1, close);
  })();
  if (titleMatch) title = decodeEntities(titleMatch).replace(/\s+/g, " ").trim().slice(0, 300);

  const src = mainRegion(html);
  const skipMore = new Set((opts.drop ?? []).flatMap((d) => DROP_TAGS[d] ?? []));
  const noImages = (opts.drop ?? []).includes("images");
  const out: string[] = [];
  let skipName: string | null = null;
  let skipDepth = 0;
  let inPre = false;
  const lists: { ordered: boolean; n: number }[] = [];
  const links: (string | null)[] = [];
  let quote = 0;
  let inCell = false;
  let rowCells = 0;

  const tail = () => out[out.length - 1] ?? "";
  const endsWithBreak = () => /\n\n$/.test(out.slice(-2).join(""));
  /** A blank line before the next block, never more than one. */
  const block = () => {
    if (out.length === 0 || endsWithBreak()) return;
    out.push(tail().endsWith("\n") ? "\n" : "\n\n");
  };
  const newline = () => {
    if (out.length && !tail().endsWith("\n")) out.push("\n");
  };
  const prefix = () => (quote > 0 ? "> ".repeat(quote) : "");
  const text = (raw: string) => {
    if (skipName) return;
    if (inPre) return void out.push(raw);
    const t = decodeEntities(raw).replace(/\s+/g, " ");
    if (!t.trim() && (out.length === 0 || tail().endsWith("\n") || tail().endsWith(" "))) return;
    if (tail().endsWith("\n") && t.trim()) out.push(prefix());
    out.push(tail().endsWith("\n") || tail().endsWith(" ") || out.length === 0 ? t.replace(/^ /, "") : t);
  };

  const n = src.length;
  const lowerSrc = src.toLowerCase(); // once: a page with thousands of <script> tags must not lower-case the page thousands of times
  let i = 0;
  let steps = 0;
  while (i < n) {
    if (++steps > 400_000) break; // a pathological page ends the conversion, it does not hang it
    const lt = src.indexOf("<", i);
    if (lt === -1) {
      text(src.slice(i));
      break;
    }
    if (lt > i) text(src.slice(i, lt));
    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (src[lt + 1] === "!" || src[lt + 1] === "?") {
      const end = src.indexOf(">", lt);
      i = end === -1 ? n : end + 1;
      continue;
    }
    const closing = src[lt + 1] === "/";
    const nameStart = lt + (closing ? 2 : 1);
    let nameEnd = nameStart;
    while (nameEnd < n && /[a-zA-Z0-9-]/.test(src[nameEnd]!)) nameEnd++;
    const tag = src.slice(nameStart, nameEnd).toLowerCase();
    if (!tag) {
      // a stray "<" in the text
      text("<");
      i = lt + 1;
      continue;
    }
    // the end of the tag, honouring quotes so that "a>b" inside an attribute does not end it early
    let j = nameEnd;
    let quoteChar = "";
    while (j < n) {
      const c = src[j]!;
      if (quoteChar) {
        if (c === quoteChar) quoteChar = "";
      } else if (c === '"' || c === "'") quoteChar = c;
      else if (c === ">") break;
      j++;
    }
    const attrSrc = src.slice(nameEnd, j);
    i = Math.min(j + 1, n);

    // raw-text elements: skip to their end tag
    if (!closing && (tag === "script" || tag === "style")) {
      const end = lowerSrc.indexOf(`</${tag}`, i);
      i = end === -1 ? n : end;
      continue;
    }

    if (skipName) {
      if (tag === skipName && !VOID.has(tag)) {
        if (closing) {
          if (--skipDepth === 0) skipName = null;
        } else skipDepth++;
      }
      continue;
    }
    if (!closing && (SKIP.has(tag) || skipMore.has(tag)) && !VOID.has(tag)) {
      skipName = tag;
      skipDepth = 1;
      continue;
    }

    if (!closing) {
      const attrs = /[=]/.test(attrSrc) ? parseAttrs(attrSrc) : {};
      switch (tag) {
        case "h1": case "h2": case "h3": case "h4": case "h5": case "h6":
          block();
          out.push(prefix() + "#".repeat(Number(tag[1])) + " ");
          break;
        case "br":
          out.push(inCell ? " " : "  \n");
          break;
        case "hr":
          block();
          out.push("---\n\n");
          break;
        case "ul": case "ol":
          if (lists.length === 0) block();
          else newline();
          lists.push({ ordered: tag === "ol", n: 0 });
          break;
        case "li": {
          newline();
          const l = lists[lists.length - 1];
          const indent = "  ".repeat(Math.max(0, lists.length - 1));
          if (l) l.n++;
          out.push(prefix() + indent + (l?.ordered ? `${l.n}. ` : "- "));
          break;
        }
        case "a":
          links.push(opts.includeLinks ? safeHref(attrs.href, opts.baseUrl) : null);
          if (links[links.length - 1]) out.push("[");
          break;
        case "strong": case "b":
          out.push("**");
          break;
        case "em": case "i":
          out.push("_");
          break;
        case "code":
          if (!inPre) out.push("`");
          break;
        case "pre":
          block();
          out.push("```\n");
          inPre = true;
          break;
        case "blockquote":
          block();
          quote++;
          break;
        case "img":
          if (!noImages && attrs.alt && attrs.alt.trim()) text(attrs.alt.trim().slice(0, 200));
          break;
        case "table":
          block();
          break;
        case "tr":
          newline();
          rowCells = 0;
          out.push("| ");
          break;
        case "td": case "th":
          inCell = true;
          rowCells++;
          break;
        default:
          if (BLOCK.has(tag)) block();
      }
      continue;
    }

    // closing tags
    switch (tag) {
      case "h1": case "h2": case "h3": case "h4": case "h5": case "h6":
        out.push("\n\n");
        break;
      case "p": case "div": case "section": case "article": case "main": case "figure": case "figcaption": case "details": case "summary": case "address": case "dl": case "dt": case "dd": case "fieldset":
        block();
        break;
      case "ul": case "ol":
        lists.pop();
        if (lists.length === 0) block();
        break;
      case "li":
        newline();
        break;
      case "a": {
        const href = links.pop();
        if (href) out.push(`](${href})`);
        break;
      }
      case "strong": case "b":
        out.push("**");
        break;
      case "em": case "i":
        out.push("_");
        break;
      case "code":
        if (!inPre) out.push("`");
        break;
      case "pre":
        if (!tail().endsWith("\n")) out.push("\n");
        out.push("```\n\n");
        inPre = false;
        break;
      case "blockquote":
        quote = Math.max(0, quote - 1);
        block();
        break;
      case "td": case "th":
        out.push(" | ");
        inCell = false;
        break;
      case "tr":
        if (rowCells > 0) out.push("\n");
        break;
      case "table":
        block();
        break;
    }
  }

  const markdown = out
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\*\*\s*\*\*/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\| \| /g, "| ")
    .trim();
  return { title, markdown };
}

/** Cuts at the last paragraph (or line, or space) before `max` characters. */
export function truncateMarkdown(md: string, max: number): { text: string; truncated: boolean } {
  if (md.length <= max) return { text: md, truncated: false };
  const cut = md.slice(0, max);
  // the nicest boundary that still keeps at least half of the allowance: a paragraph, then a line, then a word
  for (const sep of ["\n\n", "\n", " "]) {
    const at = cut.lastIndexOf(sep);
    if (at > max * 0.5) return { text: cut.slice(0, at).trimEnd(), truncated: true };
  }
  return { text: cut.trimEnd(), truncated: true };
}

/** Markdown as plain text: no symbols, links reduced to their text, lists as bullets. */
export function markdownToPlain(md: string): string {
  return md
    .replace(/```[a-z]*\n?/gi, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/^---$/gm, "")
    .replace(/^(\s*)- /gm, "$1• ")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/(^|\W)_([^_\n]+)_(?=\W|$)/g, "$1$2")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
