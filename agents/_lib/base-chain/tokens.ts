import type { Address } from "viem";

/**
 * The Base mainnet tokens the data templates know by name, with HOW each is valued. Every address was checked on chain (code present, `symbol()` and
 * `decimals()` read) and `pnpm test:live` checks them again. A token that is not here is read from the chain (symbol, decimals) and valued by its deepest pool, or left unpriced.
 */
export type PriceMethod = "chainlink-eth" | "chainlink-btc" | "peg-usd" | "pool";

export interface KnownToken {
  symbol: string;
  address: Address;
  decimals: number;
  method: PriceMethod;
}

export const CHAINLINK_BTC_USD: Address = "0x64c911996D3c6aC71f9b455B1E8E7266BcbD848F";
export const CHAINLINK_ETH_USD: Address = "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70";

export const KNOWN_TOKENS: KnownToken[] = [
  { symbol: "WETH", address: "0x4200000000000000000000000000000000000006", decimals: 18, method: "chainlink-eth" },
  { symbol: "USDC", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6, method: "peg-usd" },
  { symbol: "cbBTC", address: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", decimals: 8, method: "chainlink-btc" },
  { symbol: "USDbC", address: "0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA", decimals: 6, method: "peg-usd" },
  { symbol: "DAI", address: "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb", decimals: 18, method: "peg-usd" },
  { symbol: "USDT", address: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2", decimals: 6, method: "peg-usd" },
  { symbol: "cbETH", address: "0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22", decimals: 18, method: "pool" },
  { symbol: "wstETH", address: "0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452", decimals: 18, method: "pool" },
  { symbol: "AERO", address: "0x940181a94A35A4569E4529A3CDfB74e38FD98631", decimals: 18, method: "pool" },
  { symbol: "DEGEN", address: "0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed", decimals: 18, method: "pool" },
];

export const knownToken = (address: string): KnownToken | undefined => KNOWN_TOKENS.find((t) => t.address.toLowerCase() === address.toLowerCase());
