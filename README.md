# Claude Code for Pi Roam

Experimental local model provider for a single-user Pi Roam server on Linux. Roam owns the transcript, approvals and tool execution. Compatible turns in the same conversation reuse a `claude -p` subprocess with the existing CLI login, connected to Anthropic through a private loopback relay in the plugin. No API key or separate OAuth flow.

[Release notes](CHANGELOG.md)

## Before enabling

- Use a server you control, with Pi Roam (tested with 1.12.0), Node 26.15.1 or later and Claude Code on the server. Check `claude auth status` there. Run `claude auth login` if needed. The plugin accepts first-party Claude Pro, Max and Team logins. Check your organization's policies and current Anthropic terms for this use.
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

## Claude Performance

Open a session's **+ → Claude Performance** (Editor access). The panel updates after each Claude Code request. It covers all agents in that session since persistent counters were enabled (no backfill). Roam saves one fixed-size set of numeric totals with the session, not a request log. The counters survive worker restarts and plugin reloads; they contain no prompt text, tool names, command output, account details, session IDs or credentials. Recording is best effort: an interrupted write can lose a sample, never cause another generation. Opening the panel does not send a model request.

- **Warm** means a completed request reused its process. **Cold** means it started fresh. **Warm → cold** means it recovered from a failed continuation before forwarding. CLI launches include failed attempts, not the separate authentication checks. A missing idle process (first use, expiry, eviction or prior failure) is normal; mismatch counters apply only when an idle candidate existed.
- **Timing** shows averages and sample counts for each stage reached, including on failed requests. First token is measured from request start to the first nonempty text, thinking or tool argument delta. CLI time ends when the relay has received the request body, before rewriting. It does not include authentication or model inference. The warm and cold first-token rows show completed requests only, excluding warm → cold fallbacks.
- **Tokens** are Claude's reported usage on completed generations, not remaining subscription quota or a bill. Cache share is reads divided by uncached input + writes + reads. The thinking share only includes output from responses that report the breakdown. Last input is for the latest completion, not a sum across agents. A process hit and a prompt-cache hit are different: one saves local work, the other reuses an earlier prompt prefix upstream.
- **Tool results** counts text in the newest input frame, not older history or image bytes. One batch groups all new tool results in a completed request. Warm after tools is the fraction of these requests that reused the CLI. At 32,000 characters or more across a batch, the panel also tracks that request’s cache writes. This is a signal to investigate, not an attribution: the writes can include other messages or a cache refresh. The threshold is not an output limit. For a closer look at a large turn, use **Session Info → Context** or **Trace** when available. To limit long coding outputs at the source, set **Output lines** or **Output size** in a project's **Coding tools** settings. This provider never silently summarizes or truncates Roam's tool results for savings.

## Design and limits

- `server.ts` implements `ModelProvider` and `ModelDefinitions`; `worker.ts` contributes `ModelProviderCode`. `web.tsx` provides creation and status views. No changes to Roam, Docker, Pi CLI, or sbx-bridge are required.
- `transport/` uses Claude Code's stream-json protocol with one turn, no built-in tools, strict MCP configuration and a read-only tool inventory that refuses every execution. A fresh process replays prior messages with zero-turn acknowledgements. A warm process receives only the newest frame. A tool request returns to Roam, which decides permissions and supplies the real result on the next generation. CLI output and protocol details can change; the plugin fails on inconsistent streams or requests. Replaying a long conversation can be slower and use more quota. Complex tool schemas may be simplified. No background cache warming.
- Each worker keeps at most two idle processes, one per conversation, for up to five minutes idle. Every generation still checks `claude auth status`. Reuse requires the same session ID, login status fingerprint, launch settings and matching transcript prefix. Edits, compaction, changed model or inventory, and tool results with images trigger a fresh replay. Requests without a session ID, requests with continuation disabled and overlapping requests for the same session run separately without replacing its process.
- Claude Code can retain an inert tool denial instead of the real result. For warm turns the relay checks that the CLI consumed a unique marker on the latest input and that assistant history matches Roam. It removes the marker and replaces the denial with Roam's result before forwarding. If history diverges or a warm process exits before forwarding, the plugin can retry once with a fresh process. Warm recovery never retries after forwarding. Reuse saves local startup and replay work, not model calls.
- The CLI's `ANTHROPIC_BASE_URL` points to a relay on `127.0.0.1` with a random 256-bit path per process. It refuses requests while idle. Each generation gets a fresh response capture and can forward only one Messages request to `api.anthropic.com`. Before forwarding, it rebuilds each user message and tool result from Roam's transcript and drops what the CLI adds per request, such as account reminders. It pins the CLI's environment messages from the conversation's first request, and places the cache breakpoints on the previous and newest queries. The CLI's authenticated request headers pass through the relay in memory; they are not stored, logged or included in errors. The relay streams the response to Roam directly without asking the CLI for a second stream of partial messages.
- With initial tools, later system prompt and tool changes stay where they happened: the first request's tools keep their place and later tools are declared as deferred. If a tool's definition changes under the same name, the plugin instead uses the installed pi-ai SDK's inline-tools format to keep old definitions intact and introduce replacements in place. If a model explicitly rejects that format with HTTP 400, the worker remembers the rejection and retries with the current system prompt and tools at the top. That fallback can invalidate the prefix when tools change. Actual cache reads depend on model support, prefix length, expiry and upstream cache availability.
- Temporary prompt and tool files are private to the server user and removed after the first request. Request cancellation, timeout, idle expiry, session cleanup and plugin deactivation terminate the subprocess group. Normal CLI sign-in and subscription controls remain in effect. The plugin does not read Claude credential files, refresh tokens or store credentials.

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

## Attribution

`transport/discovery.ts`, `transport/transcript.ts`, `transport/stream.ts`, `transport/native-types.ts`, `transport/relay.ts`, `transport/rewrite.ts` and `transport/inert-mcp.mjs` are adapted from [pi-claude-code](https://github.com/earendil-works/pi-claude-code/tree/53f46bb5f05ac97c01f077b5bc7b6bb765ce415f), © 2026 Armin Ronacher, MIT (see `transport/LICENSE`). The process management in `transport/claude-process.ts` and `transport/claude-cli.ts` follows the same upstream design, with separate per-turn relay state and validated continuation across tool calls.
