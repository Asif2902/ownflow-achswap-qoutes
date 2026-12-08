import { z } from "zod";

/**
 * What an agent may reach. Declared in `defineAgent`, enforced by `createContext` on every call, shown in the gallery as badges, and the thing a reviewer
 * reads first when an agent is uploaded. Nothing is allowed by default.
 */

/** The chains the platform can read. Adding one here is a platform decision (it needs an RPC behind it), never an agent's. */
export const SUPPORTED_CHAINS: Record<number, { name: string; multicall3: `0x${string}` }> = {
  8453: { name: "Base", multicall3: "0xcA11bde05977b3631167028862bE2a173976CA11" },
};

/**
 * The JSON-RPC methods an agent can send. All of them only READ (eth_call and eth_estimateGas simulate; neither changes anything). Every write, signing and
 * node-admin method is absent, so there is no way to move funds from agent code even through the raw `request`.
 */
export const RPC_READ_METHODS: ReadonlySet<string> = new Set([
  "eth_chainId",
  "eth_blockNumber",
  "eth_call",
  "eth_estimateGas",
  "eth_gasPrice",
  "eth_getBalance",
  "eth_getCode",
  "eth_getStorageAt",
  "eth_getLogs",
  "eth_getBlockByNumber",
  "eth_getBlockByHash",
  "eth_getTransactionByHash",
  "eth_getTransactionReceipt",
]);

/**
 * Data providers the platform holds a key for. An agent declares `permissions.providers` and calls `ctx.fetch("https://<host><path>?...")`; the PLATFORM adds
 * the key when it sends the request, so agent code never sees it. The host, the header and the paths are fixed here: an agent chooses only the query. For the
 * platform's own agents: a submitted agent is refused one. Adding a provider is a platform decision (it needs a key and the provider's permission).
 */
export const PROVIDERS = {
  twelvedata: { name: "Twelve Data", host: "api.twelvedata.com", paths: ["/quote", "/market_state"], keyEnv: "TWELVEDATA_API_KEY", keyQuery: "apikey", authHeader: (key: string) => ({ authorization: `apikey ${key}` }) },
} as const;
export type ProviderId = keyof typeof PROVIDERS;
export const PROVIDER_IDS = Object.keys(PROVIDERS) as [ProviderId, ...ProviderId[]];

/** The provider a host belongs to, if any. */
export const providerOfHost = (host: string): ProviderId | undefined => {
  const h = host.toLowerCase().replace(/\.$/, "");
  return PROVIDER_IDS.find((id) => PROVIDERS[id].host === h);
};

/** Why a provider request is not allowed (null = fine). The same rules for the platform and the developer's command line. */
export function providerUrlProblem(url: URL): string | null {
  const id = providerOfHost(url.hostname);
  if (!id) return "not a provider's address";
  const p = PROVIDERS[id];
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return `${p.name} is only called with plain https`;
  if (!(p.paths as readonly string[]).includes(url.pathname)) return `only ${p.paths.join(" and ")} of ${p.name} can be called`;
  if ([...url.searchParams.keys()].some((k) => k.toLowerCase() === p.keyQuery)) return "the platform adds the key itself: the address must not carry one";
  return null;
}

const DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

export const permissionsSchema = z
  .object({
    /** Chain ids the agent reads (eth_call and friends). */
    rpc: z.array(z.number().int().refine((id) => id in SUPPORTED_CHAINS, "a chain the platform supports")).max(4).default([]),
    /** Hosts `ctx.fetch` may call (a host and its subdomains), or "any-public" for an agent whose input is a user-chosen URL (flagged for review). */
    fetch: z.union([z.literal("any-public"), z.array(z.string().toLowerCase().regex(DOMAIN, "a host like api.example.com")).max(20)]).default([]),
    /** The platform's language model through `ctx.llm`. `required`: the agent cannot work without one (the owner must pick a model). */
    llm: z.union([z.literal(false), z.object({ maxInputChars: z.number().int().min(100).max(50_000), required: z.boolean().optional() }).strict()]).default(false),
    /** Data providers called with the PLATFORM's key (see PROVIDERS). Platform agents only. Left out of the result when empty, so old manifests do not change. */
    providers: z.array(z.enum(PROVIDER_IDS)).max(PROVIDER_IDS.length).optional(),
    /** `ctx.store`: a small key-value store of the instance that lasts between calls. Left out when not used, so old manifests do not change. */
    store: z.literal(true).optional(),
  })
  .strict();

export type PermissionsInput = z.input<typeof permissionsSchema>;
export type Permissions = z.output<typeof permissionsSchema>;

/** Does `host` match an allowlist entry (the host itself or one of its subdomains)? */
export function hostAllowed(host: string, allow: Permissions["fetch"]): boolean {
  if (allow === "any-public") return true;
  const h = host.toLowerCase().replace(/\.$/, "");
  return allow.some((d) => h === d || h.endsWith(`.${d}`));
}

/** The permissions in words, for the gallery badges and the review. */
export function describePermissions(p: Permissions): string[] {
  const out: string[] = [];
  for (const id of p.rpc) out.push(`reads ${SUPPORTED_CHAINS[id]?.name ?? `chain ${id}`}`);
  if (p.fetch === "any-public") out.push("fetches any public web page");
  else if (p.fetch.length > 0) out.push(`calls ${p.fetch.join(", ")}`);
  if (p.llm) out.push(p.llm.required ? "uses a language model (required)" : "can use a language model");
  for (const id of p.providers ?? []) out.push(`asks ${PROVIDERS[id].name} through the platform`);
  if (p.store) out.push("keeps data between calls");
  return out;
}
