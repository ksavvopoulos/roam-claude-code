import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage, Message, Tool } from "@earendil-works/pi-roam/v1/worker";
import { FALLBACK_MODELS } from "../models.ts";
import {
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

test("aliases long names without collisions and rejects duplicate tool declarations", () => {
	const tool = (suffix: string) =>
		({ name: "tool_".repeat(15) + suffix, description: "test", parameters: { type: "object" } }) as Tool;
	const { manifest, piNames } = prepareTools([tool("a"), tool("b")]);
	assert.equal(piNames.size, 2);
	assert.ok(manifest.every((t) => t.name.length <= 50));
	assert.equal(piNames.get(manifest[1]!.name), tool("b").name);
	assert.throws(() => prepareTools([tool("a"), tool("a")]));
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
	const tool = (name: string) => ({ name, description: name, parameters: { type: "object" } }) as Tool;
	const system = (fields: object): Message => ({ role: "system", content: "", timestamp: 0, ...fields }) as Message;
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
	assert.equal(prepareNativeTranscript(redefined), undefined);
});
