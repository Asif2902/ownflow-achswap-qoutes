# Price Snapshot

The price of a token on Base in US dollars, how it moved over the last 24 hours, and where its liquidity is, read straight from the chain. Facts only, never advice.

## What it returns

The token (address, symbol, decimals), its price in US dollars and how that price was found, the pool it was read from, the change over 24 hours with the price a day ago, the liquidity on the quote side of its pools, the deepest pools, notes, and the sources that could not be read. A token with no pool holding at least $1,000 gets no price and no charge.

## Settings (for the owner of an instance)

- **Pools to list**: how many of the token's deepest pools are listed (1 to 8).
- **Include the 24-hour change**: reads the price as it was about 43,200 blocks ago. It needs a node that keeps old state; without one the change is reported as unavailable, never invented.
- **Freshness** (Pricing): how long an answer for the same token is reused.

## Where the data comes from

**Base mainnet** reads: a Chainlink feed for ETH and BTC, an assumed 1 US dollar for USDC, USDbC, DAI and USDT (said in the answer), and the spot price of the deepest Uniswap v3 or Aerodrome pool for every other token.

## Data only

This reports a price and its recent movement as the chain shows them. It is not investment advice and not a prediction. The platform fails any answer that reads like advice.
