// Optional wire test: real installed CLI, synthetic credentials, no user config,
// no subscription or remote inference. The relay forwards to this local fixture.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { type Message, normalizeContext } from "@earendil-works/pi-roam/v1/worker";
import { modelsFromDiscovery } from "../models.ts";
import { withoutCacheControl } from "../transport/rewrite.ts";
import { claudeStream } from "../transport/stream.ts";
import { makeReplayDiagnostic } from "../transport/transcript.ts";

function reply(res: ServerResponse, index: number, tool: boolean) {
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
	const emit = (type: string, fields: object = {}) =>
		res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
	const usage = { input_tokens: 18, output_tokens: 4, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
	emit("message_start", {
		message: {
			id: `msg_${index}`,
			type: "message",
			role: "assistant",
			model: "claude-opus-5-5",
			content: [],
			usage,
			stop_reason: null,
			stop_sequence: null,
		},
	});
	// Real Opus replies include signed thinking (sometimes empty) and a
	// direct caller on each tool_use. The CLI omits caller on the next turn.
	emit("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "", signature: "" } });
	if (tool && index % 2 === 0) {
		emit("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: "Fixture" } });
	}
	emit("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: "fixture-signature" } });
	emit("content_block_stop", { index: 0 });
	emit("content_block_start", { index: 1, content_block: { type: "text", text: "" } });
	emit("content_block_delta", {
		index: 1,
		delta: { type: "text_delta", text: tool ? "Checking" : "Wire test complete" },
	});
	emit("content_block_stop", { index: 1 });
	if (tool) {
		emit("content_block_start", {
			index: 2,
			content_block: {
				type: "tool_use",
				id: `toolu_${index}`,
				name: "mcp__pi__probe",
				input: {},
				caller: { type: "direct" },
			},
		});
		for (const part of ['{"x":', "4", "2", "} "]) {
			emit("content_block_delta", { index: 2, delta: { type: "input_json_delta", partial_json: part } });
		}
		emit("content_block_stop", { index: 2 });
	}
	emit("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage });
	emit("message_stop");
	res.end();
}

const executable = process.env.ROAM_TEST_CLAUDE;
test(
	"real Claude Code CLI: warm tool continuation and cold history replay through a loopback fixture",
	{ skip: !executable },
	async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "roam-wire-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const toolCount = 5;
		const calls: { inventory: boolean; results: unknown[]; model: string }[] = [];
		const histories: unknown[][] = [];
		const server = createServer(async (req, res) => {
			if (req.method !== "POST" || req.url?.split("?")[0] !== "/v1/messages") {
				res.writeHead(404).end();
				return;
			}
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk);
			const input = JSON.parse(Buffer.concat(chunks).toString());
			histories.push(withoutCacheControl(input.messages) as unknown[]);
			const results = input.messages
				.filter((message: { role: string }) => message.role === "user")
				.slice(1)
				.map((message: { content: unknown }) => message.content);
			calls.push({
				model: input.model,
				inventory: input.tools?.some((tool: { name: string }) => tool.name === "mcp__pi__probe"),
				results,
			});
			reply(res, calls.length, results.length < toolCount);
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
import { appendFileSync } from "node:fs";
const bin=${JSON.stringify(bin)};
const home=${JSON.stringify(dir)};
appendFileSync(home+"/launches", "x");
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
		const ask = (messages: Message[], sessionId = "wire") =>
			stream(pinned, normalizeContext({ messages }), { timeoutMs: 15000, sessionId }).result();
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
		for (let index = 1; index <= toolCount; index++) {
			const turn = await ask(messages);
			assert.equal(turn.stopReason, "toolUse", `${turn.errorMessage} ${JSON.stringify(calls)}`);
			const id = `toolu_${index}`;
			assert.deepEqual(turn.content[2], { type: "toolCall", name: "probe", id, arguments: { x: 42 } });
			messages.push(turn, {
				role: "toolResult",
				toolName: "probe",
				toolCallId: id,
				content: [{ type: "text", text: `roam-supplied-result-${index}` }],
				isError: false,
				timestamp: 2 + index,
			});
		}
		const final = await ask(messages);
		assert.equal(final.stopReason, "stop", final.errorMessage);
		assert.deepEqual(final.content.at(-1), { type: "text", text: "Wire test complete" });
		assert.equal(await readFile(join(dir, "launches"), "utf8"), "x");
		const cold = await ask(messages, "replay");
		assert.equal(cold.stopReason, "stop", cold.errorMessage);
		assert.deepEqual(cold.content, final.content);
		assert.equal(await readFile(join(dir, "launches"), "utf8"), "xx");
		assert.equal(calls.length, toolCount + 2);
		for (const [index, call] of calls.entries()) {
			assert.equal(call.inventory, true);
			assert.equal(call.model, pinned.id);
			assert.equal(call.results.length, Math.min(index, toolCount));
			for (const [ordinal, blocks] of call.results.entries()) {
				assert.ok(Array.isArray(blocks));
				assert.equal(blocks.length, 1);
				assert.equal(blocks[0].tool_use_id, `toolu_${ordinal + 1}`);
				assert.equal(blocks[0].content, `roam-supplied-result-${ordinal + 1}`);
				assert.equal(blocks[0].is_error, false);
			}
		}
		assert.deepEqual(calls.at(-1), calls.at(-2));
		for (const [index, prefix] of histories.slice(0, -1).entries()) {
			assert.deepEqual(histories[index + 1]!.slice(0, prefix.length), prefix, `cache prefix ${index + 1}`);
		}
		assert.deepEqual(histories.at(-1), histories.at(-2), "warm and cold histories agree");

		// Simulate an interrupted turn after the tool result. A new process
		// must replay that result and both pieces of the resume input together.
		const signature = "fixture-signature";
		const limited = {
			...final,
			stopReason: "length",
			rawStopReason: "max_tokens",
			content: [{ type: "thinking", thinking: "", thinkingSignature: signature }],
		} satisfies Message;
		const diagnostic = makeReplayDiagnostic(
			{ role: "assistant", content: [{ type: "thinking", thinking: "", signature }] },
			limited,
		);
		const resume = [
			{ type: "text" as const, text: "Follow-up" },
			{ type: "text" as const, text: "Resume" },
		];
		const resumed = await ask(
			[
				...messages,
				{ ...limited, diagnostics: [diagnostic] },
				{ role: "user", content: resume, timestamp: 10 },
			],
			"resume",
		);
		assert.equal(resumed.stopReason, "stop", resumed.errorMessage);
		assert.equal(calls.length, toolCount + 3);
		const previous = calls.at(-2)!.results;
		assert.deepEqual(
			withoutCacheControl(calls.at(-1)!.results),
			withoutCacheControl([...previous.slice(0, -1), [...(previous.at(-1) as unknown[]), ...resume]]),
		);
	},
);
