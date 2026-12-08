# AchSwap Quote (Arc)

AchSwap's best route on Arc Mainnet (chain 5042) for a trade: the expected and minimum output, price impact, fees, gas estimate and how the route splits across DEXs, with supporting chain data. Data only: it reports what the AchSwap API and the chains return.

## Commands

- **quote** (`tokenIn`, `tokenOut`, `amount` in whole tokens): calls AchSwap `POST /quote` and returns `amountIn`, `amountOut`, `minAmountOut`, `grossAmountOut`, `rate`, `priceImpactPercent`, `slippagePercent`, `fees`, `gasEstimate`, `splits`, `route` (one row per hop), `requestId`, plus `arcBlock`, `baseUsdc`, `previousQuote`, an optional one-line `summary` and a `completeness` grade (which requested sources answered; a fact about the data, not about the trade).
- **tokens**: the tokens AchSwap lists as routable on Arc (`GET /tokens`).

Every answer also carries `sources` and `asOf`.

## Settings (for the owner of an instance)

- **AchSwap API key** (secret, required): from developer.achswap.app. Sent only to trade.achswap.app in the `x-api-key` header.
- **Quote signing key** (secret, optional, kind `privateKey`): when set, each quote carries an `attestation` (`signer`, `message`, `signature`, an EIP-191 personal signature over the request id, tokens and raw amounts) so a caller can check which agent produced it. It only signs; it never sends a transaction. Use a NEW key that holds nothing.
- **Reuse a stored quote (seconds)**: a quote for the same pair, amount, slippage and fee this recent is served from storage instead of a new AchSwap request (default 30, 0 = always ask). The answer's `storage` block says `hit`, `miss` or `off`.
- **Slippage (bps)**: sets the reported minimum output (default 50 = 0.5%).
- **Amounts**: decimals only, or decimals and raw smallest units.
- **Supporting data**: Arc block number, USDC on Base, previous quote for the same pair and size.
- **One-line AI summary**: a model restates the quote's numbers in one sentence (needs a model in AI Model).
- **Verified tokens only** and **Symbol filter**: for the tokens command.
- **Partner fee recipient / Partner fee (bps)**: shown in the fee lines when set.
- Resources: **Excluded tokens** (refused before running), **DEX labels** (rename DEXs in the route table), **Links** and **Note** (returned with each quote).
- Presets: **Quote only** and **Quote with context**.

## Where the data comes from

- AchSwap Developer API, `https://trade.achswap.app/api/v1` (`/quote`, `/tokens`): routes and prices on Arc Mainnet.
- Arc Mainnet public RPC, `https://rpc.mainnet.arc.io`: block number, and symbol/decimals of a token AchSwap does not list. Read over web requests, because the platform's chain reads cover Base only.
- Base mainnet, read directly from the chain: the USDC contract (symbol, decimals, total supply), as a reference for the same issuer's token.
- Storage (`ctx.store`, kept between calls and shared by every caller; market data only, never a caller's personal data):
  - `quote:<pair>:<amount>:<slippage>:<fee>`: the last AchSwap quote, reused within the reuse window (stored for at least 60 s).
  - `last:<pair>:<amount>`: the previous quote's output, for `previousQuote` (1 day).
  - `meta:<token>`: symbol and decimals of a token read from the Arc RPC (7 days).
- The AchSwap token list is kept in the short-lived `ctx.cache` for 10 minutes.

## Limits

Quotes are indicative: prices move and AchSwap prices the trade again when a transaction is built. This agent never builds or sends a transaction. A pair with no route, a bad key or an unavailable API is a failed run, and the caller is not charged.

## Data only

It reports figures as the sources return them, and nothing more.
