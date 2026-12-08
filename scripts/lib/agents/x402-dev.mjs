// x402 v1 for a developer's own test on BASE SEPOLIA (`pnpm agent:serve` / `pnpm agent:pay`): the same wire format as the platform's gateway, written with
// viem alone so the public kit needs no other package. Test money only: every network but Base Sepolia, and every asset but its test USDC, is refused here,
// on both sides. The facilitator (by default the public one) checks the signature and the balance, and pays the gas of the transfer.
import { getAddress, isAddress, toHex } from "viem";

export const X402_VERSION = 1;
export const NETWORK = "base-sepolia";
export const CHAIN_ID = 84532;
/** Circle's test USDC on Base Sepolia (faucet.circle.com), and its EIP-712 domain. */
export const USDC = getAddress("0x036CbD53842c5426634e7929541eC2318f3dCF7e");
export const USDC_DOMAIN = { name: "USDC", version: "2" };
export const PUBLIC_FACILITATOR = "https://x402.org/facilitator";
export const EXPLORER_TX = "https://sepolia.basescan.org/tx/";
export const PUBLIC_RPC = "https://sepolia.base.org";
const FACILITATOR_TIMEOUT_MS = 30_000;

/** "0.01" -> 10000n (USDC has 6 decimals). Refuses anything that is not a plain positive amount. */
export function usdcToRaw(text) {
  const m = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(String(text).trim());
  if (!m) throw new Error(`"${text}" is not a USDC amount (like 0.01)`);
  const raw = BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
  if (raw <= 0n) throw new Error("the amount must be above 0");
  return raw;
}
export const rawToUsdc = (raw) => {
  const r = BigInt(raw);
  return `${r / 1_000_000n}.${(r % 1_000_000n).toString().padStart(6, "0")}`.replace(/0{1,4}$/, "");
};

/** What the server asks for: an exact payment of `priceRaw` test USDC to `payTo`, for one resource. */
export function requirementsFor({ payTo, priceRaw, resource, description }) {
  return {
    scheme: "exact",
    network: NETWORK,
    maxAmountRequired: BigInt(priceRaw).toString(),
    resource,
    description,
    mimeType: "application/json",
    payTo: getAddress(payTo),
    maxTimeoutSeconds: 120,
    asset: USDC,
    extra: { ...USDC_DOMAIN },
  };
}

const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const unb64 = (s) => Buffer.from(s, "base64").toString("utf8");
export const encodeHeader = (value) => b64(JSON.stringify(value));

/** The X-PAYMENT header, read and checked for shape. Throws a readable error. */
export function decodePayment(header) {
  let p;
  try {
    p = JSON.parse(unb64(header));
  } catch {
    throw new Error("X-PAYMENT is not base64-encoded JSON");
  }
  const a = p?.payload?.authorization;
  const ok =
    p?.x402Version === X402_VERSION &&
    p?.scheme === "exact" &&
    typeof p?.network === "string" &&
    /^0x[0-9a-fA-F]+$/.test(p?.payload?.signature ?? "") &&
    a && isAddress(a.from ?? "") && isAddress(a.to ?? "") &&
    ["value", "validAfter", "validBefore"].every((k) => /^\d+$/.test(a[k] ?? "")) &&
    /^0x[0-9a-fA-F]{64}$/.test(a.nonce ?? "");
  if (!ok) throw new Error("X-PAYMENT is not an x402 v1 exact payment");
  return p;
}

/** What can be checked without the chain (the facilitator checks the rest). Returns an x402 reason, or null. */
export function checkPayment(p, req, nowSec = Math.floor(Date.now() / 1000)) {
  const a = p.payload.authorization;
  if (p.scheme !== req.scheme) return "invalid_scheme";
  if (p.network !== req.network) return "invalid_network";
  if (a.to.toLowerCase() !== req.payTo.toLowerCase()) return "invalid_exact_evm_payload_recipient_mismatch";
  if (BigInt(a.value) !== BigInt(req.maxAmountRequired)) return "invalid_exact_evm_payload_authorization_value";
  if (BigInt(a.validAfter) > BigInt(nowSec)) return "invalid_exact_evm_payload_authorization_valid_after";
  if (BigInt(a.validBefore) < BigInt(nowSec) + 6n) return "invalid_exact_evm_payload_authorization_valid_before";
  return null;
}

/**
 * The payer's side: the requirement it will pay, or the reason it will not. Only Base Sepolia test USDC, and never more than `maxRaw`
 * (so a server that asks for too much is refused before anything is signed).
 */
export function pickRequirement(accepts, maxRaw) {
  if (!Array.isArray(accepts) || accepts.length === 0) return { problem: "the server asked for a payment but offered no way to pay" };
  const ours = accepts.find((r) => r?.scheme === "exact" && r?.network === NETWORK);
  if (!ours) return { problem: `refusing to pay: this tool only pays on ${NETWORK} with test USDC (asked: ${accepts.map((r) => r?.network).join(", ")})` };
  if (!isAddress(ours.asset ?? "") || getAddress(ours.asset) !== USDC) return { problem: `refusing to pay: the asset ${ours.asset} is not Base Sepolia test USDC` };
  if (!isAddress(ours.payTo ?? "")) return { problem: "refusing to pay: the server gave no valid payTo address" };
  if (!/^\d+$/.test(ours.maxAmountRequired ?? "")) return { problem: "refusing to pay: the amount is not a number" };
  if (BigInt(ours.maxAmountRequired) > BigInt(maxRaw)) return { problem: `refusing to pay ${rawToUsdc(ours.maxAmountRequired)} USDC: more than --max ${rawToUsdc(maxRaw)}` };
  return { requirement: ours };
}

/** Signs one EIP-3009 transferWithAuthorization for exactly the requirement (a viem local account), and returns the X-PAYMENT header. */
export async function paymentHeader(account, req, now = Date.now()) {
  const nowSec = Math.floor(now / 1000);
  const authorization = {
    from: getAddress(account.address),
    to: getAddress(req.payTo),
    value: req.maxAmountRequired,
    validAfter: String(nowSec - 600), // clock skew, like the reference client
    validBefore: String(nowSec + Number(req.maxTimeoutSeconds ?? 60)),
    nonce: toHex(globalThis.crypto.getRandomValues(new Uint8Array(32))),
  };
  const signature = await account.signTypedData({
    domain: { ...USDC_DOMAIN, chainId: CHAIN_ID, verifyingContract: USDC },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "TransferWithAuthorization",
    message: { ...authorization, value: BigInt(authorization.value), validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) },
  });
  return encodeHeader({ x402Version: X402_VERSION, scheme: "exact", network: req.network, payload: { signature, authorization } });
}

/** A facilitator over HTTP: POST /verify and /settle. A refusal is an answer; only "no answer" throws. `fetcher` is replaced in tests. */
export function facilitatorClient(url = PUBLIC_FACILITATOR, fetcher = fetch) {
  const base = url.replace(/\/+$/, "");
  const post = async (path, paymentPayload, paymentRequirements) => {
    const res = await fetcher(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ x402Version: X402_VERSION, paymentPayload, paymentRequirements }),
      signal: AbortSignal.timeout(FACILITATOR_TIMEOUT_MS),
    });
    let body;
    try {
      body = await res.json();
    } catch {
      throw new Error(`the facilitator answered ${path} with ${res.status} and no JSON`);
    }
    if (res.status >= 500 && !body?.errorReason && !body?.invalidReason) throw new Error(`the facilitator failed on ${path} (${res.status})`);
    return body;
  };
  return {
    async verify(payload, req) {
      const b = await post("/verify", payload, req);
      return { isValid: b?.isValid === true, invalidReason: b?.invalidReason ?? (b?.isValid ? undefined : "unexpected_verify_error"), payer: b?.payer };
    },
    async settle(payload, req) {
      const b = await post("/settle", payload, req);
      return { success: b?.success === true, errorReason: b?.errorReason, transaction: String(b?.transaction ?? ""), network: String(b?.network ?? NETWORK), payer: b?.payer };
    },
  };
}

/** The payer's test USDC, raw units (for a friendly "go to the faucet" before signing). */
export async function usdcBalance(address, rpcUrl = PUBLIC_RPC, fetcher = fetch) {
  const data = `0x70a08231${getAddress(address).slice(2).toLowerCase().padStart(64, "0")}`;
  const res = await fetcher(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: USDC, data }, "latest"] }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await res.json();
  if (body.error || typeof body.result !== "string") throw new Error("could not read the USDC balance");
  return BigInt(body.result === "0x" ? 0 : body.result);
}

/**
 * One paid call: GET the url; on 402, pick and check the requirement, sign, and GET again with X-PAYMENT. Returns
 * `{ status, body, paid?: { requirement, settle } , problem? }`. Nothing is signed when `problem` is set.
 */
export async function payFor({ url, account, maxRaw, fetcher = fetch, now = Date.now }) {
  const read = async (res) => {
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  };
  const first = await fetcher(url, { signal: AbortSignal.timeout(60_000) });
  if (first.status !== 402) return { status: first.status, body: await read(first), problem: first.ok ? "the server answered without asking for a payment" : undefined };
  const asked = await read(first);
  const picked = pickRequirement(asked?.accepts, maxRaw);
  if (picked.problem) return { status: 402, body: asked, problem: picked.problem };
  const header = await paymentHeader(account, picked.requirement, now());
  const second = await fetcher(url, { headers: { "X-PAYMENT": header }, signal: AbortSignal.timeout(120_000) });
  const response = second.headers.get("x-payment-response");
  let settle;
  if (response) {
    try {
      settle = JSON.parse(unb64(response));
    } catch {
      settle = undefined;
    }
  }
  return { status: second.status, body: await read(second), paid: { requirement: picked.requirement, settle } };
}
