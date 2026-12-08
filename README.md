# ownflow-achswap-qoutes

**[`agents/achswap-quote`](agents/achswap-quote/README.md)** is an [OwnFlow](https://docs.ownflow.xyz/guides/build-your-own-agent) agent that reports AchSwap's best route on Arc Mainnet (chain 5042) for a trade: expected and minimum output, price impact, fees, gas estimate and route splits, with supporting chain data. Data only.

It uses the full OwnFlow Agent SDK surface: two commands (`quote`, `tokens`), owner options, resources and presets, every display type, Base chain reads, web requests to the AchSwap API and the Arc RPC, an optional one-line model summary, storage between calls (`ctx.store`), and two declared secrets: the AchSwap API key and an optional quote signing key.

This repository is a copy of the [OwnFlow Agent SDK](https://github.com/TheOwnflow/agent-sdk) (MIT, see `LICENSE`), with the `achswap-quote` agent added. The SDK's own documentation is in [`README.ownflow-sdk.md`](README.ownflow-sdk.md) and [`AGENTS.md`](AGENTS.md).
[`agents/eth-balance-demo`](agents/eth-balance-demo) is the minimal example from OwnFlow's guide.

## 1. Install

You need Node.js 20 or newer and pnpm 9.

```bash
git clone https://github.com/Asif2902/ownflow-achswap-qoutes.git
cd ownflow-achswap-qoutes
pnpm install
```

If pnpm complains about a corepack cache permission error, run `export COREPACK_HOME=$HOME/.corepack` first.

## 2. Create `.env`

```bash
cp .env.example .env
```

Then fill in these two variables in `.env` (placeholders only; never commit `.env`, it is gitignored):

```dotenv
AGENT_SECRET_ACHSWAPKEY=your-achswap-api-key      # required for live runs
AGENT_SECRET_SIGNINGKEY=0xyour-new-signing-key    # optional, a NEW key that holds no funds
```

The SDK maps a declared secret `name` to `AGENT_SECRET_<NAME>` in upper case, so `achswapKey` is `AGENT_SECRET_ACHSWAPKEY` and `signingKey` is `AGENT_SECRET_SIGNINGKEY`.
`TOKEN_SAFETY_RPC_URL` (Base RPC) can stay `https://mainnet.base.org`. `AGENT_PAYER_PRIVATE_KEY` is only for a paid call (`agent:pay`) and must be a throwaway key with Base Sepolia test USDC.

## 3. Run

```bash
Q='{"tokenIn":"0x3600000000000000000000000000000000000000","tokenOut":"0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1","amount":"100"}'

pnpm agent:run achswap-quote "$Q" --command quote                                   # replays recorded answers, no network, no key
pnpm agent:run achswap-quote "$Q" --command quote --live --mock-llm \
  --settings '{"options":{"aiSummary":true}}'                                       # real AchSwap quote (needs AGENT_SECRET_ACHSWAPKEY)
pnpm agent:run achswap-quote '{}' --command tokens --live                           # the tokens command
```

The command line has no AI model, so `--mock-llm` answers the optional summary with a fixed mock sentence. On OwnFlow the owner picks the model.

## 4. Test, validate, check

```bash
pnpm agent:test achswap-quote        # tests against recorded answers, no network
pnpm agent:validate achswap-quote    # every rule OwnFlow checks
pnpm typecheck
pnpm agent:check achswap-quote       # validate + platform build + what the review will flag
```

## 5. Storage demo

```bash
node --import tsx demo/cache-hit-demo.mjs
```

Runs the quote twice against the real services with one shared store. The first call asks AchSwap (`storage.quote: "miss"`), the second, 3 seconds later, is served from storage (`"hit"`).

## 6. Paid call (optional, test USDC only)

```bash
pnpm agent:serve achswap-quote --pay-to 0xYourWallet     # local x402 endpoint; without payment it answers 402
pnpm agent:pay "http://127.0.0.1:4021/a/achswap-quote/quote?tokenIn=0x3600...&tokenOut=0xbEf5...&amount=100"
```

## 7. Submit to OwnFlow

1. `pnpm agent:check achswap-quote` must say it is ready.
2. This public repository and its full commit hash (`git rev-parse HEAD`).
3. Create a vault on [ownflow.xyz](https://ownflow.xyz) if you do not have one.
4. Fill in OwnFlow's submission form (linked from the [build guide](https://docs.ownflow.xyz/guides/build-your-own-agent)): email, X username, repository URL, commit hash, agent folder `agents/achswap-quote`, your wallet address and vault address.
5. After acceptance: open My agents, create the agent from your code, type the AchSwap API key (and the signing key, if wanted) into its settings, set a name and price, test, publish.

## License

MIT. The SDK and its examples are Copyright (c) 2026 OwnFlow; see `LICENSE`.
