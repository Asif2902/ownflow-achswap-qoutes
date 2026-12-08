# Contributing

Thank you for looking at the OwnFlow Agent SDK. Please read this before you open an issue or a pull request: it says what we accept and how it is handled.

## How this repository works

This repository is **generated** from OwnFlow's own source repository (see the `.agent-kit` file). That is how the SDK and the platform are kept in step. So:

- A pull request here is a **proposal**. If we accept it, a maintainer makes the same change in the source repository and publishes it here in the next release. Your pull request is then closed with a link to the release, and the change is credited to you (`Co-authored-by`).
- Please do not be surprised if a pull request is closed instead of merged: that is how every accepted change reaches this repository.
- Only maintainers publish here. Nobody else has write access, and every change needs a review and a passing check.

## What we welcome

- Bug fixes in the SDK (`packages/agent-sdk`) and the command line tools (`scripts/`), with a test that fails without the fix.
- Better wording in the README, `AGENTS.md` and the error messages.
- Small, focused improvements to the two example agents or the template.

## What we do not accept here

- **Your own agent.** Agents are not added by pull request. Build it in your own repository and submit it with the form linked in the README: it goes through an automatic review and a person reads what it flags. A pull request that adds an agent folder is closed.
- A change that makes the SDK talk to a service we do not run, collect data, or read a secret it was not given.
- A change that weakens a limit (what an agent may fetch, read or spend). The limits are the point of the SDK.
- Large rewrites, new dependencies or formatting-only changes without an issue we agreed on first.
- Anything that suggests which stock or token to buy. OwnFlow shows rule-based facts, never advice.

## Before you open a pull request

1. Open an issue first for anything bigger than a small fix, and wait for a maintainer's answer.
2. Fork, branch from `main`, and keep the change small: one thing per pull request.
3. Run:
   ```bash
   pnpm install
   pnpm typecheck
   pnpm test
   pnpm agent:validate
   ```
4. Add or update a test. A bug fix without a test that fails first will be asked for one.
5. **Never include a secret**: no private key, `.env` file, API key or RPC URL with a key in it, not even in a test or a screenshot. If you did by mistake, tell us in the pull request and treat the secret as lost: change it.
6. Do not change anything under `.github/`; those files are written by the source repository and a pull request touching them is closed.

## Reporting a security problem

Do **not** open a public issue. See [SECURITY.md](SECURITY.md).

## Your contribution

By contributing you agree that your work is licensed under the repository's MIT license, and that you wrote it or have the right to share it. Be kind and respectful: see [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
