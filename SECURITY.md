# Security policy

## Report a vulnerability

Please report a security problem **privately**, not in a public issue, a pull request or a discussion:

1. Open this repository's **Security** tab, then **Report a vulnerability** (GitHub private vulnerability reporting). Direct link: <https://github.com/TheOwnflow/agent-sdk/security/advisories/new>
2. Say what you found, how to reproduce it, and what it could do. A small proof of concept helps. Do not include anyone's real keys or funds.

We will read your report, answer as soon as we can, and tell you when it is fixed. Please give us a reasonable time to fix a problem before you tell anyone else.

## What counts

- The SDK or the tools letting an agent do more than its declared permissions (fetch, chain reads, secrets, store).
- An agent's code reading a secret it was not given, or a secret leaking into output, logs or a bundle.
- A way around the checks (`agent:validate`, `agent:check`) that would hide hidden or harmful code from a reviewer.
- A dependency problem that really affects the SDK as it is used here.

## What does not

- Your own agent's bugs, and agents you wrote.
- Problems that need a computer or an account the attacker already controls.
- Reports from automated scanners with no demonstrated effect.
- The OwnFlow platform itself (the website, the API, the contracts): this repository holds only the SDK. A report about the platform is welcome through the same private form; say so in it.

## Supported versions

Only the latest commit on `main` is supported.

## Safe testing

Test on your own computer or on Base Sepolia with test funds. Do not test against other people's agents, vaults or funds, and do not attempt denial of service.
