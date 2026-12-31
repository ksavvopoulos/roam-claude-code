# Security policy

## Reporting a vulnerability

Use [GitHub private vulnerability reporting](https://github.com/ksavvopoulos/roam-claude-code/security/advisories/new) for this repository. If the form is unavailable, contact [the maintainer](https://github.com/ksavvopoulos) privately or open an issue asking only for a private contact channel. Do not post the vulnerability, sensitive details or a proof of concept in a public issue or pull request.

Include the plugin version, platform, CLI and Pi Roam versions, impact and a minimal reproduction with dummy data. Do **not** send tokens, authorization headers, relay URLs, login output, environment dumps, raw debug logs, private prompts, session identifiers or project files. If a credential was exposed, revoke it with the issuer before reporting.

This is experimental software. Fixes target the latest release. There is no guaranteed response time or backport policy.

## Trust boundaries

- Use only a **single-user** Pi and a dedicated, trusted Unix account. Roam checks the Pi's audience for new authorizations, not for revocation of already authorized work. The CLI runs with the server user's privileges. A private working directory is not a sandbox.
- Trust the CLI binary, its configuration, Pi Roam and all installed plugins. Review changes before installing. Do not run untrusted code under the same account. Do not expose the loopback relay with a port forward or proxy.
- Authentication is through the existing Claude Code login. The plugin checks login status on every generation. The relay handles authenticated requests in memory, rewrites message content and forwards to Anthropic over HTTPS. The CLI is given no built-in tools and an inert MCP inventory. Roam decides which tools can run.
- Roam retains the conversation, including tool results and replay data. Warm processes keep history in memory while idle. The plugin creates private temporary files for startup and removes them after the request; abrupt termination can leave files behind. Protect session storage, the OS temporary directory, CLI configuration, backups and logs.
- Performance counters contain numbers only. This does not mean the underlying transcript, CLI logs or external service logs are anonymous. Do not share those files to report performance.
- Tests use local fixtures. Never set test-only environment overrides in a production server or point an integration test at a live subscription.
