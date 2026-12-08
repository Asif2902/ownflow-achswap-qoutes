// `pnpm agent:serve`: the developer's own agent behind a paid x402 endpoint on THIS computer, paid with Base Sepolia test USDC. The same order as the
// platform's gateway: the command, the settings, the input and the agent's `check` first (nobody pays for a call that could never run), then the payment is
// verified, the agent runs, and the payment is settled ONLY when the run succeeded (a failed run is charged to nobody).
// It is a test tool, not the gateway: no rate limits, no running costs, no cache, no daily cap; one signature is accepted once.
import { createServer } from "node:http";
import { prepareCall } from "@ownflow/agent-sdk";
import { checkPayment, decodePayment, encodeHeader, EXPLORER_TX, rawToUsdc, requirementsFor, X402_VERSION } from "./x402-dev.mjs";

/** The query string as the gateway reads it: one value per name, a repeated name a list. */
export function queryInput(searchParams) {
  const input = {};
  for (const key of new Set(searchParams.keys())) {
    const all = searchParams.getAll(key);
    input[key] = all.length > 1 ? all : all[0];
  }
  return input;
}

/**
 * `run(job)`: runs the agent (in Node or in the Deno sandbox) -> RunOutcome. `priceRaw`: a fixed price (--price) instead of each command's default.
 * `facilitator`: { verify, settle } (x402-dev facilitatorClient, a stub in tests).
 */
export function createDevServer({ id, def, run, payTo, priceRaw, facilitator, settings, secrets, log = (m) => console.error(m) }) {
  const seen = new Set();
  const json = (res, status, body, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
  const fail = (res, status, code, message, extra = {}) => json(res, status, { error: { code, message }, ...extra });

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
      const parts = url.pathname.split("/").filter(Boolean);
      if (parts[0] !== "a" || parts[1] !== id || parts.length > 3) return fail(res, 404, "AGENT_NOT_FOUND", `this server only has /a/${id}`);
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        return fail(res, 405, "METHOD_NOT_ALLOWED", "this agent is called with GET (the input goes in the query string)");
      }
      const command = parts[2];
      const input = queryInput(url.searchParams);

      // before any payment: the same checks the gateway makes (the SDK's own, so they are exactly the platform's)
      const prepared = prepareCall(def, command, input, settings);
      if (!prepared.ok) {
        const status = prepared.kind === "unknown-command" ? 404 : prepared.kind === "invalid-settings" ? 503 : 400;
        const code = prepared.kind === "unknown-command" ? "NO_SUCH_COMMAND" : prepared.kind === "invalid-settings" ? "AGENT_NOT_READY" : "INVALID_INPUT";
        return fail(res, status, code, prepared.reason, prepared.kind === "unknown-command" ? { commands: Object.keys(def.commands) } : {});
      }
      const price = priceRaw ?? prepared.command.defaultPriceRaw;
      const requirement = requirementsFor({ payTo, priceRaw: price, resource: url.toString(), description: def.name });

      const header = req.headers["x-payment"];
      if (!header) return json(res, 402, { x402Version: X402_VERSION, error: "X-PAYMENT header is required", accepts: [requirement] });

      let payment;
      try {
        payment = decodePayment(String(header));
      } catch (e) {
        return json(res, 402, { x402Version: X402_VERSION, error: e.message, accepts: [requirement] });
      }
      const wrong = checkPayment(payment, requirement);
      if (wrong) return json(res, 402, { x402Version: X402_VERSION, error: wrong, accepts: [requirement] });
      const nonce = payment.payload.authorization.nonce.toLowerCase();
      if (seen.has(nonce)) return json(res, 402, { x402Version: X402_VERSION, error: "this payment was already used", accepts: [requirement] });
      seen.add(nonce);

      const verified = await facilitator.verify(payment, requirement);
      if (!verified.isValid) {
        log(`  payment refused by the facilitator: ${verified.invalidReason}`);
        return json(res, 402, { x402Version: X402_VERSION, error: verified.invalidReason ?? "the payment is not valid", accepts: [requirement] });
      }

      const started = Date.now();
      const outcome = await run({ command, input, settings, secrets });
      if (!outcome.ok) {
        log(`  run FAILED (${outcome.kind}): ${outcome.reason}  -> not settled, nobody is charged`);
        return fail(res, 502, "AGENT_FAILED", outcome.publicReason ?? "the agent could not produce a result; you were not charged", { reason: outcome.reason });
      }

      const settled = await facilitator.settle(payment, requirement);
      if (!settled.success) {
        log(`  settle FAILED: ${settled.errorReason ?? "unknown"} -> the answer is withheld`);
        return json(res, 402, { x402Version: X402_VERSION, error: settled.errorReason ?? "the payment could not be settled", accepts: [requirement] });
      }
      const u = outcome.usage ?? {};
      log(
        `  paid ${rawToUsdc(price)} USDC by ${verified.payer ?? payment.payload.authorization.from} -> ${requirement.payTo}\n` +
          `  tx ${EXPLORER_TX}${settled.transaction}\n` +
          `  run ${Date.now() - started} ms (chain reads ${u.rpc ?? 0}, web requests ${u.fetch ?? 0}, store writes ${u.storeWrites ?? 0}, model calls ${u.llm ?? 0})`,
      );
      return json(res, 200, { agent: id, cached: false, ...outcome.output }, { "x-payment-response": encodeHeader(settled), "access-control-expose-headers": "X-PAYMENT-RESPONSE" });
    } catch (e) {
      log(`  error: ${e instanceof Error ? e.message : String(e)}`);
      if (!res.headersSent) fail(res, 500, "INTERNAL", e instanceof Error ? e.message : "error");
    }
  });
}
