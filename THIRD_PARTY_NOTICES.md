# Third-party notices

## pi-claude-code

`transport/discovery.ts`, `transport/transcript.ts`, `transport/stream.ts`, `transport/native-types.ts`, `transport/relay.ts`, `transport/rewrite.ts` and `transport/inert-mcp.mjs` are adapted from [pi-claude-code](https://github.com/earendil-works/pi-claude-code/tree/53f46bb5f05ac97c01f077b5bc7b6bb765ce415f), © 2026 Armin Ronacher, MIT (see the [original license](transport/LICENSE)). The process management in `transport/claude-process.ts` and `transport/claude-cli.ts` follows the same upstream design, with separate per-turn relay state and validated continuation across tool calls.

## External software

This project does not distribute Claude Code, Pi Roam or a subscription. They are separate products subject to their own terms and licenses. The dependency lockfile records the development and test dependencies. The MIT license in this repository does not grant use of third-party accounts, services or marks.
