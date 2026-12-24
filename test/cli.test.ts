// Optional wire test: real installed CLI, synthetic credentials, no user config,
// no subscription or remote inference. The relay forwards to this local fixture.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { type Message, normalizeContext } from "@earendil-works/pi-roam/v1/worker";
import { modelsFromDiscovery } from "../models.ts";
import { claudeStream } from "../transport/stream.ts";

function reply(res: ServerResponse, tool: boolean) {
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
	const emit = (type: string, fields: object = {}) =>
		res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
	const usage = { input_tokens: 18, output_tokens: 4, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
	emit("message_start", {
		message: {
			id: tool ? "msg_first" : "msg_second",
			type: "message",
			role: "assistant",
			model: "claude-opus-5-5",
			content: [],
			usage,
			stop_reason: null,
			stop_sequence: null,
		},
	});
	emit("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
	emit("content_block_delta", {
		index: 0,
		delta: { type: "text_delta", text: tool ? "Checking" : "Wire test complete" },
	});
	emit("content_block_stop", { index: 0 });
	if (tool) {
		emit("content_block_start", {
			index: 1,
			content_block: { type: "tool_use", id: "toolu_test", name: "mcp__pi__probe", input: {} },
		});
		emit("content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: '{"x":42}' } });
		emit("content_block_stop", { index: 1 });
	}
	emit("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage });
	emit("message_stop");
	res.end();
}

const executable = process.env.ROAM_TEST_CLAUDE;
test(
	"real Claude Code CLI: tool request, history replay and text through a loopback fixture",
	{ skip: !executable },
	async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "roam-wire-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const calls: { inventory: boolean; replay: boolean; model: string }[] = [];
		const server = createServer(async (req, res) => {
			if (req.method !== "POST" || req.url?.split("?")[0] !== "/v1/messages") {
				res.writeHead(404).end();
				return;
			}
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk);
			const input = JSON.parse(Buffer.concat(chunks).toString());
			const replay = JSON.stringify(input.messages).includes("roam-supplied-result");
			calls.push({
				model: input.model,
				inventory: input.tools?.some((tool: { name: string }) => tool.name === "mcp__pi__probe"),
				replay,
			});
			if (calls.length > 2 || (calls.length === 2 && !replay)) {
				res.writeHead(400).end();
				return;
			}
			reply(res, !replay);
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		t.after(() => {
			server.closeAllConnections();
			server.close();
		});
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		const shim = join(dir, "local.mjs");
		const bin = resolve(executable!);
		await writeFile(
			shim,
			`#!/usr/bin/env node
if (process.argv[2] === "auth") {
 console.log(JSON.stringify({loggedIn:true,authMethod:"claude.ai",subscriptionType:"team"}));
 process.exit(0);
}
const bin=${JSON.stringify(bin)};
const home=${JSON.stringify(dir)};
process.execve(bin,[bin,...process.argv.slice(2)],{...process.env,HOME:home,CLAUDE_CONFIG_DIR:home,ANTHROPIC_API_KEY:"offline-test"});
`,
			{ mode: 0o700 },
		);
		process.env.ROAM_CLAUDE_BIN = shim;
		// The CLI reaches this fixture only through the plugin's turn relay.
		process.env.ROAM_CLAUDE_UPSTREAM = `http://127.0.0.1:${address.port}`;
		const stream = claudeStream(fileURLToPath(new URL("../transport/inert-mcp.mjs", import.meta.url)), t.signal);
		const [pinned] = modelsFromDiscovery([{ value: "claude-opus-5-5" }]);
		assert.ok(pinned);
		const ask = (messages: Message[]) =>
			stream(pinned, normalizeContext({ messages }), { timeoutMs: 15000 }).result();
		const messages: Message[] = [
			{
				role: "system",
				content: "Use the configured test tool.",
				toolsAdded: [
					{
						name: "probe",
						description: "Fixture",
						parameters: { type: "object", properties: { x: { type: "number" } } },
					},
				],
				timestamp: 1,
			},
			{ role: "user", content: "Check the fixture.", timestamp: 2 },
		];
		const first = await ask(messages);
		assert.equal(first.stopReason, "toolUse", `${first.errorMessage} ${JSON.stringify(calls)}`);
		assert.deepEqual(first.content[1], { type: "toolCall", name: "probe", id: "toolu_test", arguments: { x: 42 } });
		const second = await ask([
			...messages,
			first,
			{
				role: "toolResult",
				toolName: "probe",
				toolCallId: "toolu_test",
				content: [{ type: "text", text: "roam-supplied-result" }],
				isError: false,
				timestamp: 3,
			},
		]);
		assert.equal(second.stopReason, "stop", second.errorMessage);
		assert.deepEqual(second.content, [{ type: "text", text: "Wire test complete" }]);
		assert.deepEqual(calls, [
			{ inventory: true, replay: false, model: pinned.id },
			{ inventory: true, replay: true, model: pinned.id },
		]);
	},
);
