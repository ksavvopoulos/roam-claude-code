# Contributing

Open a [bug report or feature request](https://github.com/ksavvopoulos/roam-claude-code/issues/new/choose) for non-sensitive questions. For a possible vulnerability, follow [SECURITY.md](SECURITY.md) instead. Use synthetic examples, not real session content or CLI logs.

## Development

Roam builds plugin source directly; installing the plugin needs no separate build step. For development, use a fresh checkout on Linux with Node 26.15.1 or later and npm:

```sh
npm ci --ignore-scripts
npm run build
# Optional: exercise an installed CLI with an isolated home, dummy key and local HTTP fixture.
ROAM_TEST_CLAUDE="$(command -v claude)" npm test
```

GitHub Actions uses the locked npm dependencies and runs the default build on pull requests, pushes to `main` and `v*` tags. It needs no Claude login or API keys. The build checks TypeScript and the manifest and runs offline tests with a fake CLI, a real isolated Pi Roam server and a worker. The optional CLI test is skipped unless `ROAM_TEST_CLAUDE` is set. Under Node's test runner only, `ROAM_CLAUDE_UPSTREAM` can point the relay at a loopback fixture; otherwise the relay uses `api.anthropic.com` and refuses any other upstream. Tests do not establish live Claude compatibility, account eligibility or billing. The hyphenated name produces a harmless naming warning: this plugin defines no agent tools of its own.

Alternatively, in a separate clean checkout with TypeScript 5.9.3 on PATH, run `node scripts/link-sdk.mjs "$(command -v pi-roam)"` to link an installed Pi Roam SDK, then `npm run build`. Do not run `npm ci` or `npm install` over the development links.

## Pull requests

1. Branch from `main`. Keep the change focused, and include a regression test when fixing a bug.
2. Keep Roam in control of history, approvals and tool execution. Preserve per-generation login checks. Never retry a stale continuation after forwarding. Do not expose credentials, prompts, tool contents or session identifiers in diagnostics.
3. For protocol changes, cover warm and cold replay against the loopback fixture. Keep all tests offline. Do not add a production flag that permits an arbitrary upstream.
4. Update English and German messages together for UI changes. Document user-visible behavior and any new stored data.
5. Run `npm run build` and `git diff --check`. Describe your verification and any skipped tests. Do not include generated files, local paths, private timestamps from your sessions or account data.

Contributions are made under the [MIT license](LICENSE). Keep third-party licenses and attributions intact.
