import { fileURLToPath } from "node:url";
import { runAgent } from "@ownflow/agent-sdk/testing";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { recoverMessageAddress } from "viem";
import { describe, expect, it } from "vitest";
import agent from "../agent.js";

/**
 * Every outside answer is replayed from test/fixtures (no network):
 *   quote-usdc-eurc.json  a live 100 USDC -> EURC quote (AchSwap /quote + /tokens, Arc RPC, Base USDC multicall, a mock model answer)
 *   tokens.json           the live AchSwap token list
 *   not-erc20.json        a live Arc RPC answer for a contract that is not a token
 *   upstream-errors.json  hand-written AchSwap error answers (422 NO_ROUTE, 401 UNAUTHORIZED)
 *   lp-token-no-route.json a live run for an AchSwap V2 LP token: Arc RPC metadata read, then AchSwap 422 NO_ROUTE
 * The API key is never recorded; tests pass the stand-in "test-secret-achswapKey" and no signing key, except the signing test, which makes a fresh key at run time.
 */
const fixtures = fileURLToPath(new URL("./fixtures", import.meta.url));
const NOW = () => new Date("2026-12-08T15:00:00Z");
const USDC = "0x3600000000000000000000000000000000000000";
const EURC = "0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1";
const EXECUTOR = "0xF69036De0e32566CfF7C79c29229D441cdE3e48E";
const quote = (amount = "100") => ({ tokenIn: USDC, tokenOut: EURC, amount });
const full = { options: { aiSummary: true } };
const secrets = { achswapKey: "test-secret-achswapKey" }; // the optional signingKey is left unset
const LP = "0x1d5423c45ed251af2fe91746a828cc556c342fe3"; // an AchSwap V2 pair (an ERC-20 the token list does not have)

describe("achswap-quote: quote", () => {
  it("returns AchSwap's route, outputs and supporting data", async () => {
    const r = await runAgent(agent, quote(), { fixtures, secrets, command: "quote", settings: full, now: NOW });
    expect(r).toMatchObject({ ok: true, output: { chainId: 5042, tokenIn: { symbol: "USDC" }, tokenOut: { symbol: "EURC" }, amountIn: 100, splits: 5, completeness: { grade: "A", score: 100 } } });
    if (!r.ok) return;
    const o = r.output as any;
    expect(o.amountOut).toBeGreaterThan(o.minAmountOut);
    expect(o.route[0]).toMatchObject({ split: 1, hop: 1, path: "USDC -> EURC" });
    expect(o.baseUsdc).toMatchObject({ symbol: "USDC", decimals: 6 });
    expect(o.arcBlock).toBeGreaterThan(0);
    expect(o.summary).toContain("100 USDC");
    expect(o.raw).toBeUndefined();
  });

  it("uses every kind of outside access it declared", async () => {
    const r = await runAgent(agent, quote(), { fixtures, secrets, command: "quote", settings: full, now: NOW });
    const ops = new Set(r.ops.map((x) => x.op));
    for (const op of ["fetch", "rpc.request", "llm.complete"]) expect(ops.has(op)).toBe(true);
  });

  it("remembers the previous quote in the store and reports the change", async () => {
    const r = await runAgent(agent, quote(), { fixtures, secrets, command: "quote", now: NOW, store: {} });
    expect(r).toMatchObject({ ok: true, output: { previousQuote: null } });
    const key = Object.keys((r as any).store).find((k) => k.startsWith("last:"))!;
    const prevOut = (r as any).store[key].amountOut;
    const again = await runAgent(agent, quote(), { fixtures, secrets, command: "quote", now: NOW, store: { [key]: { amountOut: prevOut / 2, at: "2026-12-08T14:00:00.000Z" } } });
    expect(again).toMatchObject({ ok: true, output: { previousQuote: { at: "2026-12-08T14:00:00.000Z", changePercent: 100 } } });
  });

  it("options change the answer: raw units, no extras, DEX labels, links and note", async () => {
    const settings = {
      options: { amountFormat: "both", extras: [] },
      resources: { dexLabels: [{ term: "Topaz", meaning: "Topaz DEX" }], links: ["https://trade.achswap.app/"], note: "Run by AchSwap" },
    };
    const r = await runAgent(agent, quote(), { fixtures, secrets, command: "quote", settings, now: NOW });
    expect(r).toMatchObject({ ok: true, output: { raw: { amountIn: "100000000" }, arcBlock: null, baseUsdc: null, previousQuote: null, links: ["https://trade.achswap.app/"], note: "Run by AchSwap" } });
    if (r.ok) expect((r.output as any).route[0].dex).toBe("Topaz DEX");
    expect(r.ops.some((x) => x.op === "rpc.request" || x.op === "llm.complete")).toBe(false);
  });

  it("refuses bad input before running", async () => {
    const run = (input: object, settings?: object) => runAgent(agent, input, { fixtures, secrets, command: "quote", settings: settings as never });
    expect(await run({ tokenIn: "nope", tokenOut: EURC, amount: "1" })).toMatchObject({ ok: false, kind: "invalid-input" });
    expect(await run(quote("-1"))).toMatchObject({ ok: false, kind: "invalid-input" });
    expect(await run({ tokenIn: EURC, tokenOut: EURC, amount: "1" })).toMatchObject({ ok: false });
    expect(await run({ tokenIn: USDC, tokenOut: "0x0000000000000000000000000000000000000000", amount: "1" })).toMatchObject({ ok: false });
    expect(await run(quote(), { resources: { excludedTokens: [EURC] } })).toMatchObject({ ok: false });
    expect(await run(quote(), { options: { partnerFeeBps: 10 } })).toMatchObject({ ok: false });
  });

  it("fails (no charge) on an amount with too many decimals", async () => {
    const r = await runAgent(agent, quote("1.1234567"), { fixtures, secrets, command: "quote", settings: { options: { extras: [] } } });
    expect(r).toMatchObject({ ok: false, kind: "failure" });
  });

  it("fails when tokenOut is not an ERC-20 on Arc (read from the Arc RPC)", async () => {
    const r = await runAgent(agent, { tokenIn: USDC, tokenOut: EXECUTOR, amount: "1" }, { fixtures, secrets, command: "quote", settings: { options: { extras: [] } } });
    expect(r).toMatchObject({ ok: false, kind: "failure" });
  });

  it("fails on AchSwap errors: no route, bad key", async () => {
    const opts = { fixtures, secrets, command: "quote", settings: { options: { extras: [] } } };
    const noRoute = await runAgent(agent, quote("5"), opts);
    expect(noRoute).toMatchObject({ ok: false, kind: "failure" });
    expect(JSON.stringify(noRoute)).toContain("NO_ROUTE");
    const badKey = await runAgent(agent, quote("7"), opts);
    expect(JSON.stringify(badKey)).toContain("UNAUTHORIZED");
  });
});

describe("achswap-quote: storage and signing", () => {
  it("serves a recent quote from ctx.store on the second call (no second AchSwap request)", async () => {
    const first = await runAgent(agent, quote(), { fixtures, secrets, command: "quote", now: NOW, store: {} });
    expect(first).toMatchObject({ ok: true, output: { storage: { quote: "miss", quoteAgeSeconds: null } } });
    const later = () => new Date(NOW().getTime() + 12_000);
    const second = await runAgent(agent, quote(), { fixtures, secrets, command: "quote", now: later, store: first.store });
    expect(second).toMatchObject({ ok: true, output: { storage: { quote: "hit", quoteAgeSeconds: 12 } } });
    expect(second.ops.filter((x) => x.op === "fetch" && JSON.stringify(x).includes("/quote"))).toEqual([]);
    if (first.ok && second.ok) expect((second.output as any).amountOut).toBe((first.output as any).amountOut);
  });

  it("asks AchSwap again once the stored quote is older than the reuse window, or when reuse is off", async () => {
    const first = await runAgent(agent, quote(), { fixtures, secrets, command: "quote", now: NOW, store: {} });
    const stale = await runAgent(agent, quote(), { fixtures, secrets, command: "quote", now: () => new Date(NOW().getTime() + 45_000), store: first.store });
    expect(stale).toMatchObject({ ok: true, output: { storage: { quote: "miss" } } });
    const off = await runAgent(agent, quote(), { fixtures, secrets, command: "quote", settings: { options: { reuseQuoteSeconds: 0 } }, now: NOW, store: first.store });
    expect(off).toMatchObject({ ok: true, output: { storage: { quote: "off" } } });
  });

  it("keeps Arc token metadata in the store, so the second call skips the Arc RPC", async () => {
    const opts = { fixtures, secrets, command: "quote", settings: { options: { extras: [], reuseQuoteSeconds: 0 } }, now: NOW };
    const first = await runAgent(agent, { tokenIn: USDC, tokenOut: LP, amount: "1" }, { ...opts, store: {} });
    expect(JSON.stringify(first)).toContain("NO_ROUTE");
    expect(Object.keys(first.store).some((k) => k.startsWith("meta:"))).toBe(true);
    const second = await runAgent(agent, { tokenIn: USDC, tokenOut: LP, amount: "1" }, { ...opts, store: first.store });
    expect(JSON.stringify(second)).toContain("NO_ROUTE");
    expect(second.ops.some((x) => x.op === "fetch" && JSON.stringify(x).includes("rpc.mainnet.arc.io"))).toBe(false);
  });

  it("signs the quote with the optional signing key, and leaves it unsigned without one", async () => {
    const signingKey = generatePrivateKey();
    const r = await runAgent(agent, quote(), { fixtures, secrets: { ...secrets, signingKey }, command: "quote", now: NOW });
    expect(r.ok).toBe(true);
    const a = (r as any).output.attestation;
    expect(a.signer).toBe(privateKeyToAccount(signingKey).address);
    expect(await recoverMessageAddress({ message: a.message, signature: a.signature })).toBe(a.signer);
    expect(JSON.stringify(r)).not.toContain(signingKey.slice(2));
    const unsigned = await runAgent(agent, quote(), { fixtures, secrets, command: "quote", now: NOW });
    expect(unsigned).toMatchObject({ ok: true, output: { attestation: null } });
  });
});

describe("achswap-quote: tokens", () => {
  it("lists verified tokens", async () => {
    const r = await runAgent(agent, {}, { fixtures, secrets, command: "tokens", now: NOW });
    expect(r).toMatchObject({ ok: true, output: { chainId: 5042 } });
    if (r.ok) expect((r.output as any).tokens.every((t: any) => t.verified)).toBe(true);
  });

  it("filters by symbol", async () => {
    const r = await runAgent(agent, {}, { fixtures, secrets, command: "tokens", settings: { options: { symbolFilter: "eur" } }, now: NOW });
    expect(r).toMatchObject({ ok: true, output: { count: 1, tokens: [{ symbol: "EURC" }] } });
  });
});
