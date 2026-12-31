import assert from "node:assert/strict";
import test from "node:test";
import { type AssistantMessage, getCurrentTools, type Message, type Tool } from "@earendil-works/pi-roam/v1/worker";
import { FALLBACK_MODELS } from "../models.ts";
import type { NativeMessage } from "../transport/native-types.ts";
import {
	getInitialSystemMessages,
	makeReplayDiagnostic,
	normalizeInputSchema,
	prepareFrames,
	prepareMessages,
	prepareNativeTranscript,
	prepareTools,
} from "../transport/transcript.ts";

const model = FALLBACK_MODELS[0]!;
const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const assistant: AssistantMessage = {
	role: "assistant",
	api: model.api,
	provider: model.provider,
	model: model.id,
	usage,
	content: [{ type: "text", text: "answer" }],
	stopReason: "stop",
	timestamp: 2,
};
const user: Message = { role: "user", content: "question", timestamp: 1 };
const tool = (name: string) => ({ name, description: name, parameters: { type: "object" } }) as Tool;
const system = (fields: object): Message => ({ role: "system", content: "", timestamp: 0, ...fields }) as Message;

test("groups adjacent input and sends only the last user turn for inference", () => {
	const frames = prepareFrames([user, user, assistant, user]);
	assert.equal(frames.length, 3);
	assert.equal(frames[0]?.message.content.length, 2);
	assert.equal(frames[0]?.shouldQuery, false);
	assert.equal(frames[2]?.shouldQuery, undefined);
	assert.throws(() => prepareFrames([assistant]));
});

test("preserves native blocks only for an unedited response from the same model", () => {
	const native = { role: "assistant", content: [{ type: "text", text: "answer", marker: "original" }] } as const;
	const saved: AssistantMessage = {
		...assistant,
		diagnostics: [makeReplayDiagnostic({ ...native, content: [...native.content] }, assistant)],
	};
	const replay = (entry: AssistantMessage) =>
		prepareFrames(prepareMessages([user, entry, user], model))[1]?.message.content;
	assert.deepEqual(replay(saved), native.content);
	assert.deepEqual(replay({ ...saved, model: "other" }), assistant.content);
	assert.deepEqual(replay({ ...saved, content: [{ type: "text", text: "changed" }] }), [
		{ type: "text", text: "changed" },
	]);
});

test("keeps replay inputs and environment snapshots isolated from later edits", () => {
	const input = { file: { path: "original" } };
	const thinking = { type: "thinking", thinking: "plan", signature: "signed" } as const;
	const use = { type: "tool_use", id: "1", name: "mcp__pi__read", input } as const;
	const output: AssistantMessage = {
		...assistant,
		content: [
			{ type: "thinking", thinking: "plan", thinkingSignature: "signed" },
			{ type: "toolCall", id: "1", name: "read", arguments: input },
		],
	};
	const native = { role: "assistant" as const, content: [thinking, use] };
	const saved = { ...output, diagnostics: [makeReplayDiagnostic(native, output, [{ text: "latest" }])] };
	const earlier = { ...output, diagnostics: [makeReplayDiagnostic(native, output, [{ text: "old" }])] };
	const history = [earlier, saved, assistant, user];
	const snapshot = getInitialSystemMessages(history);
	assert.deepEqual(snapshot, [{ text: "latest" }]);
	snapshot.pop();
	assert.deepEqual(getInitialSystemMessages(history), [{ text: "latest" }]);

	const replay = () => prepareFrames([saved, user])[0]!.message.content;
	const blocks = replay();
	assert.deepEqual(blocks, native.content);
	blocks.pop();
	assert.deepEqual(replay(), native.content);
	input.file.path = "edited";
	assert.deepEqual(replay(), [use]);
});

test("aliases long names without collisions and rejects duplicate tool declarations", () => {
	const longTool = (suffix: string) => tool("tool_".repeat(15) + suffix);
	const { manifest, piNames } = prepareTools([longTool("a"), longTool("b")]);
	assert.equal(piNames.size, 2);
	assert.ok(manifest.every((t) => t.name.length <= 50));
	assert.equal(piNames.get(manifest[1]!.name), longTool("b").name);
	assert.throws(() => prepareTools([longTool("a"), longTool("a")]));
	assert.deepEqual(normalizeInputSchema({ type: "object", properties: { x: { type: ["number", "null"] } } }), {
		type: "object",
		properties: { x: { type: "number" } },
	});
});

test("repairs dangling calls and excludes interrupted assistant turns", () => {
	const call: AssistantMessage = {
		...assistant,
		content: [{ type: "toolCall", id: "id", name: "run", arguments: {} }],
		stopReason: "toolUse",
	};
	const result = prepareMessages([user, call, user, { ...assistant, stopReason: "aborted" }], model);
	assert.deepEqual(
		result.map((m) => m.role),
		["user", "assistant", "toolResult", "user"],
	);
	assert.ok(result[2]?.role === "toolResult" && result[2].isError);
});

test("keeps later tool changes in place for the native form", () => {
	const messages: Message[] = [
		system({ content: "prompt", toolsAdded: [tool("bash")] }),
		user,
		assistant,
		system({ toolsAdded: [tool("probe")] }),
		user,
		assistant,
		system({ toolsRemoved: [{ name: "bash" }] }),
		user,
	];
	const plan = prepareNativeTranscript(messages);
	assert.ok(plan);
	assert.deepEqual(prepareNativeTranscript(messages, prepareTools(getCurrentTools(messages))), plan);
	assert.deepEqual(
		plan.requestTools.map((entry) => [entry.name, entry.defer_loading === true, !!entry.cache_control]),
		[
			["mcp__pi__bash", false, true],
			["__pi_deferred_placeholder__", true, false],
			["mcp__pi__probe", true, false],
		],
	);
	assert.deepEqual(plan.systemInjections, [
		{
			beforeAssistant: 1,
			content: [{ type: "tool_addition", tool: { type: "tool_reference", name: "mcp__pi__probe" } }],
		},
		{
			beforeAssistant: null,
			content: [{ type: "tool_removal", tool: { type: "tool_reference", name: "mcp__pi__bash" } }],
		},
	]);
	assert.equal(prepareNativeTranscript([user, assistant, user]), undefined);
	const redefined = [...messages, system({ toolsAdded: [{ ...tool("probe"), description: "changed" }] }), user];
	const inline = prepareNativeTranscript(redefined, prepareTools(getCurrentTools(redefined)));
	assert.ok(inline?.inline);
	assert.deepEqual(inline.requestTools, plan.requestTools.slice(0, 2));
	assert.deepEqual(inline, prepareNativeTranscript(redefined));
});

test("reuses prepared schemas without decorating the inventory or changing declaration order", () => {
	const first = tool("name.with.alias");
	const messages = [system({ toolsAdded: [first] }), user, assistant, system({ toolsAdded: [tool("later")] }), user];
	const current = prepareTools(getCurrentTools(messages));
	const plan = prepareNativeTranscript(messages, current);
	assert.ok(plan);
	assert.deepEqual(plan, prepareNativeTranscript(messages));
	assert.equal(plan.requestTools[0]?.input_schema, current.manifest[0]?.inputSchema);
	assert.equal(plan.requestTools[2]?.input_schema, current.manifest[1]?.inputSchema);
	assert.equal(current.nativeTools[0]?.cache_control, undefined);
	assert.equal(current.nativeTools[1]?.defer_loading, undefined);

	const reordered = [...messages, system({ toolsRemoved: [{ name: first.name }], toolsAdded: [first] }), user];
	assert.deepEqual(
		prepareNativeTranscript(reordered, prepareTools(getCurrentTools(reordered))),
		prepareNativeTranscript(reordered),
	);
});

test("anchors consecutive system changes to replayable turns, skipping stale signed thinking", () => {
	const signed: AssistantMessage = {
		...assistant,
		content: [{ type: "thinking", thinking: "plan", thinkingSignature: "signed" }],
	};
	const native: NativeMessage = {
		role: "assistant",
		content: [{ type: "thinking", thinking: "plan", signature: "signed" }],
	};
	const edited = { ...signed, diagnostics: [makeReplayDiagnostic(native, assistant)] };
	const saved = { ...signed, diagnostics: [makeReplayDiagnostic(native, signed)] };
	const messages = [
		system({ toolsAdded: [tool("bash")] }),
		user,
		assistant,
		system({ content: "one" }),
		edited,
		system({ content: "two" }),
		user,
		saved,
		system({ content: "three" }),
		user,
		assistant,
		system({ content: "tail" }),
		edited,
		user,
	];
	const plan = prepareNativeTranscript(messages);
	assert.deepEqual(
		plan?.systemInjections.map(({ beforeAssistant, content }) => [beforeAssistant, content[0]?.text]),
		[
			[1, "one"],
			[1, "two"],
			[2, "three"],
			[null, "tail"],
		],
	);
});


test("same-name tool changes keep the initial schema and replace it in place", () => {
	const original = tool("read");
	const replacement = { ...original, description: "revision 2", parameters: { type: "object", properties: { path: { type: "string" } } } };
	const first = [system({ toolsAdded: [original] }), user];
	const changed = [
		...first,
		assistant,
		system({ toolsRemoved: [{ name: "read" }], toolsAdded: [replacement] }),
		user,
	];
	const plan = prepareNativeTranscript(changed, prepareTools(getCurrentTools(changed)));
	assert.ok(plan?.inline);
	assert.deepEqual(plan.requestTools, prepareNativeTranscript(first)?.requestTools);
	assert.deepEqual(plan.systemInjections, [{
		beforeAssistant: null,
		content: [{
			type: "tool_addition",
			tool: { type: "tool_definition", definition: prepareTools([replacement]).nativeTools[0] },
		}],
	}]);
});

test("thinking-only output at the token limit cannot split a resumed user frame or shift system changes", () => {
	const thinking = { type: "thinking", thinking: "", signature: "signed" } as const;
	const partial: AssistantMessage = {
		...assistant,
		stopReason: "length",
		content: [{ type: "thinking", thinking: "", thinkingSignature: thinking.signature }],
	};
	const native: NativeMessage = { role: "assistant", content: [thinking] };
	const saved = { ...partial, diagnostics: [makeReplayDiagnostic(native, partial)] };
	const resume: Message = { role: "user", content: "continue", timestamp: 3 };
	const history = [
		system({ toolsAdded: [tool("read")] }),
		user,
		system({ content: "update" }),
		saved,
		resume,
		assistant,
		system({ content: "tail" }),
		user,
	];
	const before = structuredClone(history);
	const frames = prepareFrames(history);
	assert.deepEqual(frames.map((frame) => frame.type), ["user", "assistant", "user"]);
	assert.deepEqual(frames[0]!.message.content, [{ type: "text", text: "question" }, { type: "text", text: "continue" }]);
	assert.deepEqual(prepareNativeTranscript(history)?.systemInjections.map((item) => item.beforeAssistant), [0, null]);
	assert.deepEqual(history, before);
	for (const block of [
		{ type: "text", text: "partial answer" },
		{ type: "toolCall", id: "call", name: "read", arguments: {} },
	] as const) {
		const visible = { ...partial, content: [...partial.content, block] };
		const wire = block.type === "text" ? block : { type: "tool_use" as const, id: block.id, name: "mcp__pi__read", input: {} };
		const mixed = { ...native, content: [thinking, wire] };
		const entry = { ...visible, diagnostics: [makeReplayDiagnostic(mixed, visible)] };
		assert.deepEqual(prepareFrames([user, entry, resume])[1]?.message.content, mixed.content);
	}
});
