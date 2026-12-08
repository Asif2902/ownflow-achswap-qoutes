import type { Address } from "viem";

/**
 * What the Token Safety Check reads. The template reports on tokens on **Base mainnet (8453)** whatever network the gateway itself runs
 * on (it only READS: a gateway on Base Sepolia still reports on real Base tokens), so these are Base mainnet protocol addresses, kept in one
 * place like `packages/shared/src/deployments.ts` keeps per-network defaults. The RPC URL is NOT here: it comes from `TOKEN_SAFETY_RPC_URL`.
 * `pnpm test:live` (opt-in) checks that every address below still has code.
 */
export const REPORT_CHAIN_ID = 8453;

export const BASE = {
  weth: "0x4200000000000000000000000000000000000006" as Address,
  usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address,
  uniswapV3Factory: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD" as Address,
  aerodromeFactory: "0x420DD381b31aEf6683db6B902084cB0FFECe40Da" as Address,
  /** Chainlink ETH / USD (8 decimals): prices the WETH side of a pool. */
  ethUsdFeed: "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70" as Address,
} as const;

/** Uniswap V3 fee tiers (hundredths of a basis point). */
export const UNISWAP_V3_FEES = [100, 500, 3_000, 10_000] as const;

/** Third-party token-security API (free tier, no key). */
export const GOPLUS_API = "https://api.gopluslabs.io/api/v1/token_security";
