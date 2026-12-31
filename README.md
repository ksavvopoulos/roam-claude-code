# Claude Code for Pi Roam

[![CI](https://github.com/ksavvopoulos/roam-claude-code/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ksavvopoulos/roam-claude-code/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/ksavvopoulos/roam-claude-code)](https://github.com/ksavvopoulos/roam-claude-code/releases/latest)

Use a locally signed-in Claude Code CLI as a model provider in **single-user Pi Roam on Linux**. Roam keeps the conversation, asks for approvals and runs tools. You do not need to configure a separate API key in Roam.

> **Experimental community plugin.** Not affiliated with or endorsed by Anthropic or Earendil. Check the current [Claude Code documentation](https://code.claude.com/docs/en/overview), [Anthropic terms](https://www.anthropic.com/legal/consumer-terms) and your organization's policies before enabling it. An accepted login does not guarantee that this use is permitted, covered by your plan or free of extra charges.

[Install](#install) · [How it works](#how-it-works) · [Performance](#performance) · [Operating guide](docs/operation.md) · [Changelog](CHANGELOG.md)

## What you get

- **Model discovery:** choose a pinned model or follow a CLI alias. Refresh the list without sending a prompt.
- **Warm processes:** reuse the same CLI across compatible turns, including after Roam tools. Edited history, an account change or incompatible settings trigger fresh replay.
- **Prompt caching:** keep stable history prefixes when supported, without sending background requests to keep a cache warm.
- **Session diagnostics:** inspect reuse, first-token latency, token usage and large tool results in the English or German performance panel.

## Before you install

- Use a Linux machine and Unix account you control. Tested with Pi Roam 1.12.0 and Node.js 26.15.1. Install Claude Code on the server and verify the login there with `claude auth status`. The plugin checks for a first-party Claude Pro, Max or Team login.
- Only the Pi owner can add this provider. Use a private project, not Global. Agents inherit model access. If anyone else has an active role anywhere on the Pi, new authorizations are refused. Already authorized work is not cancelled.
- **Check billing separately.** Disable extra usage in your account or organization if you don't want to use credits. A rejection or overage warning can arrive after a charge. Zero API prices in the picker are placeholders, not a billing report.

## Install

With Pi Roam running, clone a release on the server. Review the source before installation. The locked install below satisfies Roam’s dependency check without running package install scripts.

```sh
git clone --branch v0.2.1 https://github.com/ksavvopoulos/roam-claude-code.git
cd roam-claude-code
npm ci --ignore-scripts
pi-roam plugin check .
pi-roam plugin install "$PWD" --yes
```

1. In a private project, open **Settings → + New → Model provider → Claude Code Subscription** and select **Make**.
2. Choose a Claude Code model in a new session. If the provider already exists, use **Refresh models** in its settings.
3. Keep the cloned folder in place. To disable the plugin, switch sessions to another provider and run `pi-roam plugin off roam-claude-code`.

For executable paths, model selection, upgrades and removal, see the [operating guide](docs/operation.md).

## How it works

```mermaid
flowchart LR
    R[Pi Roam session] -->|history and tool results| W[Provider worker]
    W -->|validated input| C[Local Claude Code CLI]
    C -->|loopback HTTP| L[Turn relay]
    L -->|HTTPS| A[Anthropic Messages API]
    A -->|stream| L
    L -->|text, thinking and tool calls| W
    W -->|tool requests| R
    R -->|approvals and execution| T[Roam tools]
    T -->|results| R
```

The CLI receives an inert tool inventory, not permission to run your tools. The relay validates the continuation and uses Roam's actual results. It handles authenticated traffic in memory, so the machine, CLI installation and plugin must be trusted. Model requests leave the machine; this is **not** local inference. See [security boundaries](SECURITY.md) and [protocol details](docs/operation.md#design-and-limits).

## Performance

Open **Session → + → Claude Performance** with Editor access. The plugin saves numeric totals with the session, not a request trace. The counters exclude prompt text, tool contents, account details and credentials. Opening the panel doesn't start a generation.

In one sample of 117 completed requests across two sessions, 105 reused the CLI. Mean local CLI preparation for an HTTP request was **17.7 ms warm** versus **375.4 ms cold**. This measures local work, not total response time or billing. [Methodology and limitations](docs/performance.md)

## Get involved

[Contributing and offline tests](CONTRIBUTING.md) · [Report a bug](https://github.com/ksavvopoulos/roam-claude-code/issues/new/choose) · [Report a vulnerability privately](SECURITY.md)

Released under the [MIT license](LICENSE). Parts of the transport are adapted from [pi-claude-code](https://github.com/earendil-works/pi-claude-code) by Armin Ronacher. See [third-party notices](THIRD_PARTY_NOTICES.md) and the [original MIT license](transport/LICENSE).
