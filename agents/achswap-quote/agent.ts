import { AgentFailure, defineAgent, s, z } from "@ownflow/agent-sdk";
import { erc20Abi, getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { fromUnits, sig, toUnits } from "./lib/amounts.js";
import { readArc } from "./lib/arc.js";

/**
 * AchSwap Quote: AchSwap's best route on Arc Mainnet (chain 5042) for a trade, with the expected output, price impact, fees and the route's splits,
 * plus supporting data. Data only: it reports what the AchSwap API and the chains return, never whether to trade.
 *
 * Where each piece comes from:
 *   AchSwap Developer API (ctx.fetch + the owner's API key)  POST /quote and GET /tokens at https://trade.achswap.app/api/v1 (Arc data)
 *   Arc Mainnet RPC (ctx.fetch, JSON-RPC)                     block number, and symbol/decimals of a token the API list does not have
 *   Base mainnet (ctx.rpc(8453), the platform's chain read)    USDC on Base: the same issuer's token, as a reference (the sandbox reads only Base)
 *   A model (ctx.llm, optional)                               one plain sentence restating the quote's numbers
 *   ctx.store (kept between calls, shared by every caller)    recent quotes (reused for `reuseQuoteSeconds`), the previous quote per pair and size,
 *                                                             and Arc token metadata read from the RPC (7 days). Market data only, never a caller's data.
 *   ctx.cache (short-lived scratch)                           the AchSwap token list for 10 minutes
 *   signingKey (optional secret, kind privateKey)             signs each quote so a caller can check which agent produced it
 */

const ACH_API = "https://trade.achswap.app/api/v1";
const USDC_ARC = "0x3600000000000000000000000000000000000000";
const NATIVE = "0x0000000000000000000000000000000000000000";
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

type Token = { address: string; symbol: string; name: string; decimals: number; verified: boolean };
type AchError = { error?: { code?: string; message?: string } };
type Hop = { dex: string; pool: string | null; tokenIn: string; tokenOut: string };
type AchQuote = {
  amountIn: string; amountOut: string; minAmountOut: string; grossAmountOut: string; slippageBps: number;
  fees: { protocolBps: number; protocolAmount: string; partnerBps: number; partnerAmount: string };
  priceImpactBps: number | null; gasEstimate: string | null; route: { shareBps: number; hops: Hop[] }[]; requestId: string;
};

/** Native USDC and the 0x3600 ERC-20 are one balance, so a trade between them is refused (the API answers 400 too). */
const isUsdc = (a: string) => a.toLowerCase() === USDC_ARC || a.toLowerCase() === NATIVE;

/** An AchSwap API answer that is not 200 becomes a failure the caller is not charged for. */
function achFailure(status: number, text: string): AgentFailure {
  let code = `HTTP_${status}`;
  try {
    code = (JSON.parse(text) as AchError).error?.code ?? code;
  } catch {
    // not JSON: keep the HTTP status
  }
  const shown: Record<string, string> = {
    NO_ROUTE: "AchSwap found no route for this pair and amount",
    INVALID_REQUEST: "AchSwap refused the request (a token or the amount is not valid)",
    UNAUTHORIZED: "the AchSwap API key in this agent's settings is missing, wrong or revoked",
    RATE_LIMITED: "the AchSwap API key is over its per-minute limit; try again shortly",
  };
  return new AgentFailure(`AchSwap API ${status} ${code}`, shown[code] ?? `the AchSwap API is unavailable right now (${code})`);
}

const tokenRow = z.object({ address: z.string(), symbol: z.string(), name: z.string(), decimals: z.number(), verified: z.boolean() });
const routeRow = z.object({ split: z.number(), sharePercent: z.number(), hop: z.number(), dex: z.string(), pool: z.string(), path: z.string() });

export default defineAgent({
  id: "achswap-quote",
  name: "AchSwap Quote (Arc)",
  description: "AchSwap's best route on Arc Mainnet for a trade: expected output, minimum output, price impact, fees and route splits, with supporting chain data. Data only.",
  category: "defi",
  version: "0.1.0",
  defaultPrice: "0.005",
  cacheTtl: { default: 0, min: 0, max: 60 }, // 0: a quote must be fresh, and the answer reads ctx.store
  timeoutMs: 30_000,
  dataSources: [
    "AchSwap Developer API (trade.achswap.app/api/v1: /quote and /tokens), Arc Mainnet",
    "Arc Mainnet public RPC (rpc.mainnet.arc.io)",
    "Base mainnet, read directly from the chain (USDC token contract)",
  ],
  permissions: {
    rpc: [8453],
    fetch: ["trade.achswap.app", "rpc.mainnet.arc.io"],
    llm: { maxInputChars: 2_000 },
    store: true,
  },
  secrets: {
    achswapKey: s.secret({ label: "AchSwap API key", help: "From the AchSwap Developer Portal (developer.achswap.app). Sent only to trade.achswap.app.", hosts: ["trade.achswap.app"] }),
    signingKey: s.secret({
      label: "Quote signing key (optional)",
      help: "A NEW key used only to sign each quote, so callers can check it came from this agent. It never sends a transaction. Never a wallet that holds funds.",
      hosts: [],
      kind: "privateKey",
      optional: true,
    }),
  },
  options: z.object({
    slippageBps: s.number({ label: "Slippage (bps)", help: "Sets the minimum output AchSwap reports. 50 = 0.5%.", min: 0, max: 2_000, integer: true, default: 50 }),
    amountFormat: s.select({ label: "Amounts", help: "Show token amounts as decimals, or also as raw smallest units.", options: [{ value: "decimal", label: "Decimals" }, { value: "both", label: "Decimals and raw units" }], default: "decimal" }),
    extras: s.list({
      label: "Supporting data",
      help: "Extra facts added to each quote. Each one is one more outside read.",
      options: [{ value: "arcBlock", label: "Arc block number" }, { value: "baseUsdc", label: "USDC on Base (reference)" }, { value: "previousQuote", label: "Previous quote for this pair" }],
      max: 3,
      default: ["arcBlock", "baseUsdc", "previousQuote"],
    }),
    reuseQuoteSeconds: s.number({ label: "Reuse a stored quote (seconds)", help: "A quote for the same pair and amount this recent is served from storage instead of asking AchSwap again. 0 = always ask.", min: 0, max: 300, integer: true, default: 30 }),
    aiSummary: s.boolean({ label: "One-line AI summary", help: "A model restates the quote's numbers in one sentence. Needs a model chosen in AI Model.", default: false }),
    verifiedOnly: s.boolean({ label: "Verified tokens only", help: "The tokens command lists only tokens AchSwap marks as verified.", default: true }),
    symbolFilter: s.text({ label: "Symbol filter", help: "The tokens command lists only symbols containing this text. Empty = all.", max: 20, pattern: /^[A-Za-z0-9.]*$/, patternHint: "letters, digits and dots", default: "" }),
    partnerFeeRecipient: s.address({ label: "Partner fee recipient", help: "Optional: an Arc address that would receive a partner fee, shown in the quote's fee lines.", optional: true }),
    partnerFeeBps: s.number({ label: "Partner fee (bps)", help: "0 to 100. Needs a fee recipient. 0 = no partner fee.", min: 0, max: 100, integer: true, default: 0 }),
  }),
  resources: z.object({
    excludedTokens: s.tokenList({ label: "Excluded tokens", help: "Arc token addresses this agent refuses to quote.", max: 50, default: [] }),
    dexLabels: s.glossary({ label: "DEX labels", help: "Rename a DEX in the route table, e.g. 'Aero CL = Aerodrome concentrated'.", max: 30, default: [] }),
    links: s.urlList({ label: "Links", help: "https links returned with each quote (for example the AchSwap app). Hosts must be ones this agent may reach.", max: 5, default: [] }),
    note: s.longText({ label: "Note", help: "A short note returned with each quote, e.g. who runs this agent.", max: 500, default: "" }),
  }),
  presets: [
    { id: "lean", name: "Quote only", description: "Just the AchSwap quote: no supporting reads, no model.", options: { extras: [], aiSummary: false } },
    { id: "full", name: "Quote with context", description: "The quote plus Arc block, USDC on Base, the previous quote and a one-line summary.", options: { extras: ["arcBlock", "baseUsdc", "previousQuote"], aiSummary: true } },
  ],
  commands: {
    quote: {
      description: "AchSwap's best route for tokenIn -> tokenOut and an amount, with expected and minimum output, price impact, fees and splits.",
      input: z.object({
        tokenIn: s.address({ label: "Token in", help: "Arc token address you pay, e.g. 0x3600000000000000000000000000000000000000 (USDC)." }),
        tokenOut: s.address({ label: "Token out", help: "Arc token address you receive, e.g. 0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1 (EURC)." }),
        amount: s.text({ label: "Amount", help: "Amount of token in, in whole tokens, e.g. 100 or 0.5.", min: 1, max: 40, pattern: /^\d+(\.\d+)?$/, patternHint: "a positive number like 100 or 0.5" }),
      }),
      output: z.object({
        chainId: z.literal(5042),
        tokenIn: tokenRow,
        tokenOut: tokenRow,
        amountIn: z.number(),
        amountOut: z.number(),
        minAmountOut: z.number(),
        grossAmountOut: z.number(),
        rate: z.number(),
        raw: z.object({ amountIn: z.string(), amountOut: z.string(), minAmountOut: z.string() }).optional(),
        priceImpactPercent: z.number().nullable(),
        slippagePercent: z.number(),
        fees: z.object({ protocolBps: z.number(), protocolAmount: z.number(), partnerBps: z.number(), partnerAmount: z.number() }),
        gasEstimate: z.number().nullable(),
        splits: z.number(),
        route: z.array(routeRow),
        requestId: z.string(),
        arcBlock: z.number().nullable(),
        baseUsdc: z.object({ address: z.string(), symbol: z.string(), decimals: z.number(), totalSupply: z.number(), block: z.number() }).nullable(),
        previousQuote: z.object({ amountOut: z.number(), at: z.string(), changePercent: z.number() }).nullable(),
        summary: z.string().optional(),
        storage: z.object({ quote: z.enum(["hit", "miss", "off"]), quoteAgeSeconds: z.number().nullable(), tokenMeta: z.enum(["hit", "miss", "not-needed"]), storedKeys: z.number() }),
        attestation: z.object({ signer: z.string(), message: z.string(), signature: z.string() }).nullable(),
        completeness: z.object({ grade: z.string(), score: z.number(), reasons: z.array(z.object({ id: z.string(), severity: z.string(), reason: z.string() })) }),
        links: z.array(z.string()),
        note: z.string(),
      }),
      display: [
        { type: "keyValue", title: "Quote", items: [
          { label: "Pay", path: "amountIn", format: "number" }, { label: "Token in", path: "tokenIn.symbol" },
          { label: "Receive (expected)", path: "amountOut", format: "number" }, { label: "Token out", path: "tokenOut.symbol" },
          { label: "Receive (minimum)", path: "minAmountOut", format: "number" }, { label: "Rate (out per in)", path: "rate", format: "number" },
          { label: "Price impact (%)", path: "priceImpactPercent", format: "percent" }, { label: "Slippage (%)", path: "slippagePercent", format: "percent" },
          { label: "Gas estimate (units)", path: "gasEstimate", format: "number" }, { label: "Arc block", path: "arcBlock", format: "number" },
        ] },
        { type: "table", title: "Route", rows: "route", columns: [{ key: "split", label: "Split" }, { key: "sharePercent", label: "Share (%)", format: "percent" }, { key: "hop", label: "Hop" }, { key: "dex", label: "DEX" }, { key: "path", label: "Path" }, { key: "pool", label: "Pool" }] },
        { type: "markdown", title: "Summary", path: "summary" },
        { type: "keyValue", title: "Storage", items: [{ label: "Quote from storage", path: "storage.quote" }, { label: "Stored quote age (s)", path: "storage.quoteAgeSeconds", format: "number" }, { label: "Token metadata", path: "storage.tokenMeta" }, { label: "Keys stored", path: "storage.storedKeys", format: "number" }, { label: "Signed by", path: "attestation.signer", format: "address" }] },
        { type: "grade", title: "Data completeness", grade: "completeness.grade", score: "completeness.score", reasons: "completeness.reasons" },
        { type: "json", title: "Fees and references", path: "fees" },
      ],
    },
    tokens: {
      description: "The tokens AchSwap lists as routable on Arc Mainnet, with addresses, symbols and decimals.",
      input: z.object({}),
      output: z.object({ chainId: z.literal(5042), count: z.number(), tokens: z.array(tokenRow) }),
      display: { type: "table", title: "Tokens", rows: "tokens", columns: [{ key: "symbol", label: "Symbol" }, { key: "name", label: "Name" }, { key: "decimals", label: "Decimals", format: "number" }, { key: "verified", label: "Verified", format: "boolean" }, { key: "address", label: "Address", format: "address" }] },
      defaultPrice: "0.001",
    },
  },
  freeTextKeys: ["tokenIn", "tokenOut", "tokens", "route", "note", "links"],
  /** Refuses a call before anything runs (and before any payment). */
  check(command, input, settings) {
    if (command !== "quote") return null;
    const { tokenIn, tokenOut } = input as { tokenIn: string; tokenOut: string };
    if (tokenIn.toLowerCase() === tokenOut.toLowerCase()) return "tokenIn and tokenOut must differ";
    if (isUsdc(tokenIn) && isUsdc(tokenOut)) return "native USDC and USDC (0x3600...) are one balance on Arc; there is nothing to swap";
    const excluded = (settings.resources as { excludedTokens: string[] }).excludedTokens.map((a) => a.toLowerCase());
    if (excluded.includes(tokenIn.toLowerCase()) || excluded.includes(tokenOut.toLowerCase())) return "this agent's owner excluded one of these tokens";
    const o = settings.options as { partnerFeeBps: number; partnerFeeRecipient?: string };
    if (o.partnerFeeBps > 0 && !o.partnerFeeRecipient) return "the partner fee needs a fee recipient in the settings";
    return null;
  },
  async run(ctx, command, input) {
    const o = ctx.options as { slippageBps: number; reuseQuoteSeconds: number; amountFormat: "decimal" | "both"; extras: string[]; aiSummary: boolean; verifiedOnly: boolean; symbolFilter: string; partnerFeeRecipient?: string; partnerFeeBps: number };
    const r = ctx.resources as { excludedTokens: string[]; dexLabels: { term: string; meaning: string }[]; links: string[]; note: string };

    /** AchSwap's token list, kept in ctx.cache for 10 minutes (it changes rarely). */
    async function tokenList(): Promise<Token[]> {
      const hit = await ctx.cache.get("ach:tokens");
      if (Array.isArray(hit)) return hit as Token[];
      const res = await ctx.fetch(`${ACH_API}/tokens`, { headers: { "x-api-key": ctx.secrets.achswapKey as string }, accept: "json" });
      if (res.status !== 200) throw achFailure(res.status, res.text);
      const raw = (JSON.parse(res.text) as { tokens?: Partial<Token>[] }).tokens;
      if (!Array.isArray(raw)) throw new AgentFailure("AchSwap /tokens had no list", "the AchSwap token list could not be read");
      const list = raw
        .filter((t) => typeof t.address === "string" && ADDRESS.test(t.address) && typeof t.decimals === "number")
        .map((t) => ({ address: getAddress(t.address as string), symbol: String(t.symbol ?? "?"), name: String(t.name ?? t.symbol ?? "?"), decimals: t.decimals as number, verified: t.verified === true }));
      await ctx.cache.set("ach:tokens", list, 600);
      return list;
    }

    if (command === "tokens") {
      const filter = o.symbolFilter.toLowerCase();
      const tokens = (await tokenList()).filter((t) => (!o.verifiedOnly || t.verified) && (!filter || t.symbol.toLowerCase().includes(filter)));
      ctx.log.info("tokens listed", { count: tokens.length });
      return { chainId: 5042 as const, count: tokens.length, tokens };
    }

    // ---- quote ----
    const q = input as { tokenIn: string; tokenOut: string; amount: string };
    const tokenIn = getAddress(q.tokenIn.toLowerCase());
    const tokenOut = getAddress(q.tokenOut.toLowerCase());
    const list = await tokenList();
    const known = (a: string) => list.find((t) => t.address.toLowerCase() === a.toLowerCase());

    // Arc RPC: block number, and symbol/decimals for a token the AchSwap list does not have (one batched request per token)
    const reasons: { id: string; severity: string; reason: string }[] = [];
    let arcBlock: number | null = null;
    let tokenMeta: "hit" | "miss" | "not-needed" = "not-needed";
    async function arcToken(address: string): Promise<Token> {
      const hit = known(address);
      if (hit) return hit;
      const stored = await ctx.store.get<Token>(`meta:${address}`);
      if (stored) {
        tokenMeta = "hit";
        return stored;
      }
      tokenMeta = "miss";
      const read = await readArc(ctx.fetch, address).catch((e: Error) => {
        throw new AgentFailure(`Arc RPC: ${e.message}`, "the token could not be read from Arc");
      });
      arcBlock = read.block;
      if (read.decimals === undefined) throw new AgentFailure("no decimals()", `${address} is not an ERC-20 token on Arc`);
      const token = { address, symbol: read.symbol ?? "?", name: read.symbol ?? "?", decimals: read.decimals, verified: false };
      await ctx.store.set(`meta:${address}`, token, { ttlSeconds: 7 * 86_400 }); // decimals and symbol do not change
      return token;
    }
    const tIn = await arcToken(tokenIn);
    const tOut = await arcToken(tokenOut);
    const amountIn = toUnits(q.amount, tIn.decimals);
    if (!amountIn) throw new AgentFailure("bad amount", `amount must be a positive number with at most ${tIn.decimals} decimals for ${tIn.symbol}`);

    // AchSwap API: the quote (the API key goes only to trade.achswap.app, in a header)
    const body: Record<string, string | number> = { tokenIn, tokenOut, amountIn, slippageBps: o.slippageBps, chainId: 5042 };
    if (o.partnerFeeBps > 0 && o.partnerFeeRecipient) Object.assign(body, { feeBps: o.partnerFeeBps, feeRecipient: getAddress(o.partnerFeeRecipient.toLowerCase()) });
    const quoteKey = `quote:${tokenIn}:${tokenOut}:${amountIn}:${o.slippageBps}:${o.partnerFeeBps}`;
    let quote: AchQuote | undefined;
    let quoteState: "hit" | "miss" | "off" = "off";
    let quoteAgeSeconds: number | null = null;
    if (o.reuseQuoteSeconds > 0) {
      const saved = await ctx.store.get<{ at: string; quote: AchQuote }>(quoteKey);
      const age = saved ? (ctx.now().getTime() - Date.parse(saved.at)) / 1000 : Infinity;
      if (saved && age >= 0 && age <= o.reuseQuoteSeconds) {
        quote = saved.quote;
        quoteState = "hit";
        quoteAgeSeconds = Math.round(age);
      } else quoteState = "miss";
    }
    if (!quote) {
      const res = await ctx.fetch(`${ACH_API}/quote`, { method: "POST", json: body, headers: { "x-api-key": ctx.secrets.achswapKey as string }, accept: "json" });
      if (res.status !== 200) throw achFailure(res.status, res.text);
      quote = JSON.parse(res.text) as AchQuote;
      if (o.reuseQuoteSeconds > 0) await ctx.store.set(quoteKey, { at: ctx.now().toISOString(), quote }, { ttlSeconds: Math.max(60, o.reuseQuoteSeconds) });
    }
    if (typeof quote.amountOut !== "string" || !Array.isArray(quote.route)) throw new AgentFailure("AchSwap /quote: unexpected shape", "AchSwap returned an answer this agent cannot read");
    if (ctx.signal.aborted) throw new AgentFailure("deadline reached", "the quote took too long");

    const out = (u: string) => sig(fromUnits(u, tOut.decimals));
    const amountOut = out(quote.amountOut);
    const amountInNum = sig(fromUnits(amountIn, tIn.decimals));
    const label = (dex: string) => r.dexLabels.find((g) => g.term.toLowerCase() === dex.toLowerCase())?.meaning ?? dex;
    const sym = (a: string) => known(a)?.symbol ?? (a.toLowerCase() === tIn.address.toLowerCase() ? tIn.symbol : a.toLowerCase() === tOut.address.toLowerCase() ? tOut.symbol : `${a.slice(0, 6)}...`);
    const route = quote.route.slice(0, 12).flatMap((split, i) =>
      split.hops.slice(0, 4).map((h, j) => ({ split: i + 1, sharePercent: split.shareBps / 100, hop: j + 1, dex: label(h.dex), pool: h.pool ?? "unknown", path: `${sym(h.tokenIn)} -> ${sym(h.tokenOut)}` })),
    );

    // Arc block (if not read already), USDC on Base and the previous quote: each optional, each a missing source rather than a failure
    if (o.extras.includes("arcBlock") && arcBlock === null) {
      try {
        arcBlock = (await readArc(ctx.fetch)).block;
      } catch (e) {
        ctx.log.warn("Arc RPC unavailable", { error: String(e) });
        reasons.push({ id: "arc-rpc", severity: "warning", reason: "The Arc RPC did not answer; the Arc block is missing." });
      }
    }

    let baseUsdc: { address: string; symbol: string; decimals: number; totalSupply: number; block: number } | null = null;
    if (o.extras.includes("baseUsdc")) {
      try {
        const base = ctx.rpc(8453);
        const [symbol, decimals, supply] = await base.multicall({
          allowFailure: false,
          contracts: [
            { address: USDC_BASE, abi: erc20Abi, functionName: "symbol" },
            { address: USDC_BASE, abi: erc20Abi, functionName: "decimals" },
            { address: USDC_BASE, abi: erc20Abi, functionName: "totalSupply" },
          ],
        });
        const block = await base.getBlockNumber();
        baseUsdc = { address: USDC_BASE, symbol, decimals, totalSupply: sig(fromUnits(supply.toString(), decimals)), block: Number(block) };
      } catch (e) {
        ctx.log.warn("Base read failed", { error: String(e) });
        reasons.push({ id: "base-rpc", severity: "warning", reason: "Base could not be read; the USDC reference is missing." });
      }
    }

    let previousQuote: { amountOut: number; at: string; changePercent: number } | null = null;
    const storeKey = `last:${tokenIn}:${tokenOut}:${amountIn}`.slice(0, 200);
    if (o.extras.includes("previousQuote")) {
      const prev = await ctx.store.get<{ amountOut: number; at: string }>(storeKey);
      if (prev && prev.amountOut > 0) previousQuote = { ...prev, changePercent: Math.round(((amountOut - prev.amountOut) / prev.amountOut) * 10_000) / 100 };
      if (quoteState !== "hit") await ctx.store.set(storeKey, { amountOut, at: ctx.now().toISOString() }, { ttlSeconds: 86_400 });
    }

    const result = {
      chainId: 5042 as const,
      tokenIn: tIn,
      tokenOut: tOut,
      amountIn: amountInNum,
      amountOut,
      minAmountOut: out(quote.minAmountOut),
      grossAmountOut: out(quote.grossAmountOut),
      rate: amountInNum > 0 ? sig(amountOut / amountInNum) : 0,
      ...(o.amountFormat === "both" ? { raw: { amountIn, amountOut: quote.amountOut, minAmountOut: quote.minAmountOut } } : {}),
      priceImpactPercent: quote.priceImpactBps === null ? null : quote.priceImpactBps / 100,
      slippagePercent: quote.slippageBps / 100,
      fees: { protocolBps: quote.fees.protocolBps, protocolAmount: out(quote.fees.protocolAmount), partnerBps: quote.fees.partnerBps, partnerAmount: out(quote.fees.partnerAmount) },
      gasEstimate: quote.gasEstimate === null ? null : Number(quote.gasEstimate),
      splits: quote.route.length,
      route,
      requestId: String(quote.requestId),
      arcBlock,
      baseUsdc,
      previousQuote,
      links: r.links,
      note: r.note,
    };

    // Model: one sentence that only restates the numbers (the platform scans it for advice wording; a failure here drops the summary, not the quote)
    let summary: string | undefined;
    if (o.aiSummary) {
      try {
        const facts = `${result.amountIn} ${tIn.symbol} -> expected ${result.amountOut} ${tOut.symbol} (minimum ${result.minAmountOut}), price impact ${result.priceImpactPercent ?? "n/a"}%, ${result.splits} split(s) via ${[...new Set(route.map((x) => x.dex))].join(", ")}.`;
        const answer = await ctx.llm.complete({
          system: "Restate the given swap quote figures in one plain sentence. Use only the given figures and add nothing else.",
          user: facts,
          maxOutputTokens: 80,
        });
        summary = answer.text.trim().slice(0, 300);
      } catch (e) {
        ctx.log.warn("model unavailable", { error: String(e) });
        reasons.push({ id: "model", severity: "info", reason: "The model did not answer; there is no summary." });
      }
    }

    // Optional signature over the key figures (privateKey secret: it only signs, the chain stays read-only)
    let attestation: { signer: string; message: string; signature: string } | null = null;
    if (ctx.secrets.signingKey) {
      const account = privateKeyToAccount(ctx.secrets.signingKey as `0x${string}`);
      const message = `achswap-quote|${result.requestId}|${tokenIn}|${tokenOut}|${amountIn}|${quote.amountOut}|${quote.minAmountOut}`;
      attestation = { signer: account.address, message, signature: await account.signMessage({ message }) };
    }
    const storedKeys = (await ctx.store.list({ limit: 100 })).length;
    const storage = { quote: quoteState, quoteAgeSeconds, tokenMeta, storedKeys };

    const asked = o.extras.length + (o.aiSummary ? 1 : 0);
    const score = asked === 0 ? 100 : Math.round(((asked - reasons.length) / asked) * 100);
    const grade = score === 100 ? "A" : score >= 60 ? "B" : "C";
    if (reasons.length === 0) reasons.push({ id: "all", severity: "info", reason: "Every requested source answered." });
    ctx.log.info("quote", { requestId: result.requestId, splits: result.splits });
    return { ...result, ...(summary ? { summary } : {}), storage, attestation, completeness: { grade, score, reasons } };
  },
});
