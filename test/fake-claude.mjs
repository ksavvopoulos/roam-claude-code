#!/usr/bin/env node
// A deterministic stream-json peer. Never loads an SDK or contacts a provider.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const send = (frame) => console.log(JSON.stringify(frame));
const args = process.argv.slice(2);
const opt = (key) => args[args.indexOf(key) + 1];
assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
assert.equal(process.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
assert.equal(process.env.ANTHROPIC_BASE_URL, undefined);
if (args[0] === "auth") {
	assert.equal(args[1], "status");
	send({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "team", apiProvider: "firstParty" });
	process.exit(0);
}
assert.equal(opt("--tools"), "");
assert.equal(opt("--permission-mode"), "dontAsk");
assert.ok(args.includes("--strict-mcp-config"));
assert.ok(args.includes("--no-session-persistence"));
if (!args.includes("--system-prompt-file")) {
	assert.deepEqual(JSON.parse(opt("--mcp-config")), { mcpServers: {} });
	const frames = await Array.fromAsync(createInterface({ input: process.stdin }));
	assert.equal(frames.length, 1);
	const init = JSON.parse(frames[0]);
	assert.equal(init.type, "control_request");
	assert.deepEqual(init.request, { subtype: "initialize" });
	const models = [
		{ value: "default", resolvedModel: "claude-opus-5-5" },
		{ value: "opus", resolvedModel: "claude-opus-5-5" },
	];
	send({
		type: "control_response",
		response: { request_id: init.request_id, subtype: "success", response: { models } },
	});
	process.exit(0);
}
assert.equal(opt("--max-turns"), "1");
readFileSync(opt("--system-prompt-file"));
// Claude Code puts its cwd early in the prompt: a per-request directory breaks prompt caching.
assert.ok(process.cwd().endsWith(join("roam-claude-code", "cwd")));
assert.notEqual(dirname(opt("--system-prompt-file")), process.cwd());
const { pi } = JSON.parse(opt("--mcp-config")).mcpServers;
const usage = { input_tokens: 10, output_tokens: 3 };
const event = (event) => send({ type: "stream_event", event });
for await (const line of createInterface({ input: process.stdin })) {
	const frame = JSON.parse(line);
	if (frame.type !== "user") continue;
	if (frame.shouldQuery === false) {
		send({ type: "result", num_turns: 0, subtype: "success" });
		continue;
	}
	const user = JSON.stringify(frame.message.content);
	if (user.includes("simulate-hang")) {
		event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
		continue;
	}
	if (user.includes("simulate-overage")) {
		send({ type: "rate_limit_event", rate_limit_info: { isUsingOverage: true } });
		continue;
	}
	if (user.includes("simulate-malformed")) {
		console.log("private-bogus-output");
		continue;
	}
	const tool = user.includes("simulate-tool");
	const replay = frame.message.content.some((b) => b.type === "tool_result");
	if (tool || replay) assert.equal(opt("--model"), "claude-opus-5-5");
	if (tool) {
		const rpc = (id, method) => `${JSON.stringify({ jsonrpc: "2.0", id, method })}\n`;
		const [list, call] = execFileSync(pi.command, pi.args, {
			input: rpc(1, "tools/list") + rpc(2, "tools/call"),
			encoding: "utf8",
		})
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.ok(list.result.tools.some((t) => t.name === "codemode"));
		assert.equal(call.result.isError, true);
	}
	const text = replay ? (user.includes("4477") ? "roam-result-ok" : "wrong-tool-result") : "offline-ready";
	const block = tool
		? { type: "tool_use", id: "call_1", name: "mcp__pi__codemode", input: { code: "console.log(121 * 37)" } }
		: { type: "text", text };
	const message = { role: "assistant", model: "fixture", id: "msg_1", usage };
	const stop_reason = tool ? "tool_use" : "end_turn";
	event({ type: "message_start", message: { ...message, content: [] } });
	event({
		type: "content_block_start",
		index: 0,
		content_block: tool ? { ...block, input: {} } : { type: "text", text: "" },
	});
	event({
		type: "content_block_delta",
		index: 0,
		delta: tool
			? { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
			: { type: "text_delta", text },
	});
	event({ type: "content_block_stop", index: 0 });
	send({ type: "assistant", message: { ...message, content: [block], stop_reason } });
	event({ type: "message_delta", delta: { stop_reason }, usage });
	event({ type: "message_stop" });
	send({ type: "result", is_error: tool, subtype: tool ? "error_max_turns" : "success", usage });
}
