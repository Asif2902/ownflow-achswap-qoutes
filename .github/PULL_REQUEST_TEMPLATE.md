## What this changes

<!-- One thing per pull request. Link the issue we agreed on: "Fixes #123". Read CONTRIBUTING.md first. -->

## Why

## How I tested it

<!-- Paste the commands you ran and what they printed. A bug fix needs a test that fails without it. -->

```
pnpm typecheck
pnpm test
pnpm agent:validate
```

## Checklist

- [ ] I read CONTRIBUTING.md; I understand this is a proposal that a maintainer may publish through the source repository.
- [ ] It is one small change, and an issue was agreed first if it is more than a small fix.
- [ ] It has a test (or it only changes words).
- [ ] It adds **no agent folder** (agents are submitted with the form, not by pull request).
- [ ] It touches nothing under `.github/`.
- [ ] It contains **no secret**: no private key, `.env`, API key, or RPC URL with a key (also not in a test or a screenshot).
- [ ] It does not widen what an agent may fetch, read or spend.
- [ ] Nothing in it reads as investment advice.
