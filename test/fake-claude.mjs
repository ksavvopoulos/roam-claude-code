#!/usr/bin/env node
// A deterministic stream-json peer. Never loads an SDK or contacts a provider:
// generations go through the plugin's relay to the loopback fixture in upstream.ts.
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
// Only generations get an endpoint, and only the plugin's loopback relay.
const relayed = /^http:\/\/127\.0\.0\.1:\d+\/turn\/[A-Za-z0-9_-]{43}$/.test(process.env.ANTHROPIC_BASE_URL ?? "");
assert.equal(relayed || process.env.ANTHROPIC_BASE_URL === undefined, true);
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
	assert.equal(process.env.ANTHROPIC_BASE_URL, undefined);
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
assert.ok(relayed);
assert.ok(!args.includes("--include-partial-messages"));
assert.equal(opt("--max-turns"), "1");
readFileSync(opt("--system-prompt-file"));
// Claude Code puts its cwd early in the prompt: a per-request directory breaks prompt caching.
assert.ok(process.cwd().endsWith(join("roam-claude-code", "cwd")));
assert.notEqual(dirname(opt("--system-prompt-file")), process.cwd());
const { pi } = JSON.parse(opt("--mcp-config")).mcpServers;
const usage = { input_tokens: 10, output_tokens: 3 };
// Like Claude Code: an environment message after the first user message and an
// account reminder in the queried message, which differs on every request.
const reminder = "<system-reminder>private-account-reminder</system-reminder>";
function withReminder(message) {
	const [first, ...rest] = message.content;
	if (first?.type === "tool_result" && typeof first.content === "string") {
		return { ...message, content: [{ ...first, content: `${first.content}\n\n${reminder}` }, ...rest] };
	}
	return { ...message, content: [{ type: "text", text: reminder }, ...message.content] };
}
function readInventory() {
	if (!pi) return [];
	const rpc = (id, method) => `${JSON.stringify({ jsonrpc: "2.0", id, method })}\n`;
	const [list, call] = execFileSync(pi.command, pi.args, {
		input: rpc(1, "tools/list") + rpc(2, "tools/call"),
		encoding: "utf8",
	})
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.equal(call.result.isError, true);
	return list.result.tools;
}
const inventory = readInventory();
const history = [];
const replies = [];
for await (const line of createInterface({ input: process.stdin })) {
	const frame = JSON.parse(line);
	history.push({ role: frame.message.role, content: frame.message.content });
	if (frame.type !== "user") continue;
	if (frame.shouldQuery === false) {
		send({ type: "result", num_turns: 0, subtype: "success" });
		continue;
	}
	const user = JSON.stringify(frame.message.content);
	if (replies.length && user.includes("simulate-exit")) process.exit(1);
	if (replies.length && user.includes("simulate-stale")) history.at(-1).content.pop();
	if (replies.length && user.includes("simulate-divergence")) history[1].content = [{ type: "text", text: "wrong" }];
	if (replies.at(-1)?.type === "tool_use") {
		// Claude retains its own inert denial instead of Roam's result.
		const content = history.at(-1).content;
		content[0] = { ...content[0], content: "inert-denial", is_error: true };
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
	if (tool) assert.ok(inventory.some((t) => t.name === "codemode"));
	const messages = history.map((message, index) => (index === history.length - 1 ? withReminder(message) : message));
	const body = {
		model: opt("--model"),
		system: [{ type: "text", text: "fixture system" }],
		messages: [messages[0], { role: "system", content: "# Environment\nfixture" }, ...messages.slice(1)],
		stream: true,
	};
	const response = await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages?beta=true`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: "Bearer fixture", "x-fixture-pid": String(process.pid) },
		body: JSON.stringify(body),
	});
	if (!response.ok) {
		await response.text();
		send({ type: "result", is_error: true, subtype: "error_during_execution", usage });
		continue;
	}
	// No partial stdout messages: the relay is the only incremental source.
	const text = await response.text();
	const events = text.split("\n").filter((row) => row.startsWith("data: ")).map((row) => JSON.parse(row.slice(6)));
	if (user.includes("simulate-after-forward")) process.exit(1);
	// Claude Code drops the provider's direct caller tag from assistant history.
	const { caller: _caller, ...block } = events.find((item) => item.type === "content_block_start").content_block;
	const delta = events.find((item) => item.type === "content_block_delta").delta;
	const reply = tool ? { ...block, input: JSON.parse(delta.partial_json) } : { ...block, text: delta.text };
	replies.push(reply);
	history.push({ role: "assistant", content: [reply] });
	send({ type: "result", is_error: tool, subtype: tool ? "error_max_turns" : "success", usage });
}
