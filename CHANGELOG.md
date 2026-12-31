# Changelog

## [0.2.1] - 2026-12-31

### Fixed

- Resume an existing conversation when a previous response reached its output limit with thinking only. Replay now matches Claude Code's grouping of the preceding tool results and the next user message. The saved transcript is unchanged. Partial answers and tool calls remain in the replay.

## [0.2.0] - 2026-12-30

### Added

- Publish under the MIT license with third-party notices, contribution and security guidelines, and a guide to interpreting the performance counters.
- Reuse compatible Claude Code processes across conversation turns and Roam tool calls. Each session worker keeps up to two idle processes for five minutes. Authentication is still checked for each generation.
- Add the **Claude Performance** session panel in English and German. Session-local numeric totals survive restarts and include startup and first-token timings, cache usage, warm reuse, and large tool-result batches. No transcript or credential data is added to the counters.
- Add a locked development environment and GitHub Actions checks for pull requests, releases and pushes to `main`. The default tests use local fixtures without a Claude account.

### Changed

- Reduce work during transcript preparation, history validation, request rewriting and streamed tool argument parsing. Stream incremental output directly from the relay.
- Keep same-name tool schema replacements in the conversation when supported. Fall back independently on explicit rejection of inline tool definitions or deferred tool changes.

### Fixed

- Accept the CLI's omission of the exact direct-caller marker during continuation without accepting changes to tool arguments, IDs or signed thinking.
- Validate that a warm CLI consumed the current input before restoring Roam's tool results. Stale process recovery is limited to one cold replay before any upstream forwarding.

## [0.1.0]

- Introduce the single-user Claude Code subscription provider, model discovery and version pinning, private loopback relay, and prompt cache prefix preservation. Roam owns the transcript, approvals and tool execution.
