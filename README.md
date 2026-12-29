# Claude Code for Pi Roam

Experimental local model provider for a single-user Pi Roam server on Linux. Roam owns the transcript, approvals and tool execution. Each generation uses a fresh `claude -p` subprocess with the existing CLI login, connected to Anthropic through a private loopback relay in the plugin. No API key or separate OAuth flow.

## Before enabling

- Use a server you control, with Pi Roam 1.10.0, Node 26 and Claude Code on the server. Check `claude auth status` there. Run `claude auth login` if needed. The plugin accepts first-party Claude Pro, Max and Team logins. Check your organization's policies and current Anthropic terms for this use.
- **A valid login does not guarantee plan billing.** If you don't want usage credits, disable them in Claude account or organization settings before testing. The provider stops on reported overage or a credits rejection, which can arrive **after** a charge. Zero API prices in the picker are placeholders, not a billing report.
- Use a private project, not Global. Only the machine owner can add this provider. Roam agents inherit model access. If anyone else has an active role anywhere on the Pi, new authorizations are refused, including for previously added providers. This does not cancel already authorized work. Do not share the Unix account, install untrusted plugins or run untrusted code under that account.

## Install

From this repository on the server, with Pi Roam running:

```sh
pi-roam plugin check .
pi-roam plugin install "$PWD" --yes
```

Open your project's **Settings → + New → Model provider → Claude Code Subscription** and choose **Make**. Pick a Claude Code model in a new session. If the provider already exists, use **Refresh models** in its settings. No need to recreate it.

## Model selection

On catalog startup and **Refresh models**, the server checks the local login and asks the CLI for its selectable models with a single `initialize` control request. No prompt is sent. The catalog is shared across this server's Claude Code providers.

- **Opus 5.5** (example): selects the exact `claude-opus-5-5` ID, not the `opus` alias. Versions are listed only while advertised; if the CLI retires a pin, select another model.
- **Opus 5.5 (auto)**: existing `opus` sessions keep following the CLI alias. The version shown is its resolution at the last refresh. Likewise for Sonnet and Haiku. **Default** follows the CLI recommendation.
- **1M**: advertised only when the CLI indicates extended context. Otherwise Roam uses 400K for Opus, Sonnet, Haiku and Fable 5 or later, and 200K for other models or when discovery fails. Claude 5 models accept 1M; the lower window makes Roam compact earlier, because long conversations cost more to reread and to rewrite after the cache expires. Output is capped at 32K by default. Discovery does not guarantee availability, billing or actual limits.
- If discovery fails after successful login, settings show a warning and keep the last in-memory list or the four original aliases. A failed login clears the list.

The executable is `~/.local/bin/claude` or `claude` on the server's PATH. An optional absolute `ROAM_CLAUDE_BIN` in the server environment takes precedence. The plugin honors `CLAUDE_CONFIG_DIR`. The child receives a small allowlist of environment variables, not the server's API keys or auth-token and endpoint overrides. It runs in a fixed, empty, private directory (`~/.cache/roam-claude-code/cwd`), not in your project. The path is fixed because Claude Code includes its working directory early in the prompt, and a per-request directory would defeat prompt caching. Only Roam should access project files or run commands. As with any CLI invocation, secure the CLI installation and user configuration.

Keep this folder in place. After editing, `pi-roam apply` rolls out pending changes. `pi-roam plugin off roam-claude-code` disables it; `pi-roam plugin remove "$PWD"` removes the folder source. Switch sessions to another provider first.

## Design and limits

- `server.ts` implements `ModelProvider` and `ModelDefinitions`; `worker.ts` contributes `ModelProviderCode`. `web.tsx` provides creation and status views. No changes to Roam, Docker, Pi CLI, or sbx-bridge are required.
- `transport/` uses Claude Code's stream-json protocol with one turn, no built-in tools, strict MCP configuration and a read-only tool inventory that refuses every execution. A fresh process replays prior messages with zero-turn acknowledgements. A tool request returns to Roam, which decides permissions and supplies the real result on the next generation. CLI output and protocol details can change; the plugin fails on inconsistent streams or requests. Replaying a long conversation can be slower and use more quota. Complex tool schemas may be simplified. No background cache warming.
- The CLI's `ANTHROPIC_BASE_URL` points to a relay on `127.0.0.1` with a random 256-bit path, created for one generation and closed afterwards. It forwards one Messages request to `api.anthropic.com` and refuses further generations after an inert tool call. Before forwarding, it rebuilds each user message and tool result from Roam's transcript and drops what the CLI adds per request, such as account reminders. It pins the CLI's environment messages from the conversation's first request, and places the cache breakpoints on the previous and newest queries. Later system prompt and tool changes stay where they happened, as Anthropic's native mid-conversation tool changes: the first request's tools keep their place and later tools are declared as deferred. If a model refuses that form, which costs no generation, the worker remembers it and uses the current system prompt and tools at the top instead; each change then rewrites the cache once. Each generation then rereads the previous one's cache and writes only the new turn. The CLI's authenticated request headers pass through the relay in memory; they are not stored, logged or included in errors. The relay also captures the streamed response, which is the authoritative result.
- Temporary prompt and tool files are private to the server user and removed after each request. Request cancellation, timeout, and plugin deactivation terminate the subprocess group. Normal CLI sign-in and subscription controls remain in effect. The plugin does not read Claude credential files, refresh tokens or store credentials.

## Development

Roam builds plugin source directly; installing the plugin needs no npm download or separate build step. To develop against a local SDK release, start from a clean checkout with TypeScript 5.9.3 on PATH:

```sh
node scripts/link-sdk.mjs "$(command -v pi-roam)"
npm run build
# Optional: exercise the installed CLI with an isolated home, dummy key and local HTTP fixture.
ROAM_TEST_CLAUDE="$(command -v claude)" npm test
```

The development links point to the installed release. Do not run `npm install` over them. The build checks TypeScript and the manifest and runs offline tests with a fake CLI, a real isolated Pi Roam server and a worker. Under Node's test runner only, `ROAM_CLAUDE_UPSTREAM` points the relay at a loopback fixture; otherwise the relay uses `api.anthropic.com` and refuses any other upstream. The optional CLI test sends synthetic input to that fixture only. Tests do not establish live Claude compatibility, account eligibility or billing. The hyphenated name produces a harmless naming warning: this plugin defines no agent tools of its own.

## Attribution

`transport/discovery.ts`, `transport/transcript.ts`, `transport/stream.ts`, `transport/native-types.ts`, `transport/relay.ts`, `transport/rewrite.ts` and `transport/inert-mcp.mjs` are adapted from [pi-claude-code](https://github.com/earendil-works/pi-claude-code/tree/53f46bb5f05ac97c01f077b5bc7b6bb765ce415f), © 2026 Armin Ronacher, MIT (see `transport/LICENSE`). This plugin starts one process per generation and omits upstream's warm-process reuse.
