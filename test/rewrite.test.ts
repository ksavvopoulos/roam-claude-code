import assert from "node:assert/strict";
import test from "node:test";
import type { NativeFrame } from "../transport/native-types.ts";
import type { NativeTranscriptPlan } from "../transport/transcript.ts";
import { rewriteRequest, withoutCacheControl } from "../transport/rewrite.ts";

// Shapes recorded from Claude Code 2.1: an account reminder in the queried
// message (a separate block, or appended to a tool result), the environment
// after the first user message, and a trailing date reminder on replays.
const reminder = "<system-reminder>\n# userEmail\nuser@example.com\n</system-reminder>\n";
const environment = "# Environment\n - Primary working directory: /fixed\n\nToday's date is 2026-12-24.";
const marker = { type: "ephemeral", ttl: "1h" };

const user = (text: string): NativeFrame => ({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });
const assistant = (id: string): NativeFrame => ({
	type: "assistant",
	message: { role: "assistant", content: [{ type: "tool_use", id, name: "mcp__pi__bash", input: {} }] },
});
const result = (id: string, text: string): NativeFrame => ({
	type: "user",
	message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: false }] },
});

/** What Claude Code sends for a replayed history ending in `frames.at(-1)`. */
function wire(frames: NativeFrame[], date = "2026-12-24"): Buffer {
	const messages = frames.map((frame, index) => {
		const content = frame.message.content as Record<string, unknown>[];
		if (index !== frames.length - 1) return { role: frame.message.role, content };
		const [first, ...rest] = content;
		return first?.type === "tool_result"
			? { role: "user", content: [{ ...first, content: `${first.content}\n\n${reminder.trimEnd()}` }, ...rest] }
			: { role: "user", content: [{ type: "text", text: reminder }, ...content] };
	});
	const replay = frames.length > 1;
	const env = replay
		? { role: "system", content: environment.replace(/\n\nToday.*$/su, "") }
		: { role: "system", content: [{ type: "text", text: environment, cache_control: marker }] };
	const tail = replay
		? [{ role: "system", content: [{ type: "text", text: `Today's date is ${date}.`, cache_control: marker }] }]
		: [];
	return Buffer.from(
		JSON.stringify({
			system: [{ type: "text", text: "prompt", cache_control: marker }],
			messages: [messages[0], env, ...messages.slice(1), ...tail],
		}),
	);
}

const rewrittenBody = (...args: Parameters<typeof rewriteRequest>) => rewriteRequest(...args).body;
const messagesOf = (body: Buffer) => JSON.parse(body.toString()).messages as unknown[];
const stripped = (body: Buffer) => withoutCacheControl(messagesOf(body)) as unknown[];
const markers = (body: Buffer) => JSON.stringify(messagesOf(body)).match(/cache_control/g)?.length ?? 0;

test("consecutive generations share their whole previous request as a cache prefix", () => {
	const first = [user("Run it.")];
	const second = [...first, assistant("t1"), result("t1", "output one")];
	const third = [...second, assistant("t2"), result("t2", "output two")];
	// prepareFrames merges a tool result and a following user message into one frame.
	const merged: NativeFrame = {
		type: "user",
		message: { role: "user", content: [...result("t3", "output three").message.content, ...user("And now?").message.content] },
	};
	const fourth = [...third, assistant("t3"), merged];

	const snapshot = rewriteRequest(wire(first), first, undefined).initialSystemMessages;
	assert.ok(snapshot);
	const requests = [
		rewrittenBody(wire(first), first, undefined),
		rewrittenBody(wire(second), second, snapshot),
		rewrittenBody(wire(third), third, snapshot),
		rewrittenBody(wire(fourth), fourth, snapshot),
	];
	for (const [index, request] of requests.entries()) {
		assert.doesNotMatch(request.toString(), /userEmail/, `request ${index} keeps the account reminder`);
		assert.ok(markers(request) <= 2, `request ${index} has too many conversation breakpoints`);
		const next = requests[index + 1];
		if (next) assert.deepEqual(stripped(next).slice(0, stripped(request).length), stripped(request));
	}
	// The final breakpoint is on the newest query, and the previous query keeps one too.
	const last = messagesOf(requests[3]!) as { role: string; content: { cache_control?: unknown }[] }[];
	assert.ok(last.at(-1)?.content.at(-1)?.cache_control);
	assert.ok(last.at(-3)?.content.at(-1)?.cache_control);
});

test("a new date goes after the cached prefix instead of changing it", () => {
	const first = [user("Run it.")];
	const second = [...first, assistant("t1"), result("t1", "output one")];
	const third = [...second, assistant("t2"), result("t2", "output two")];
	const snapshot = rewriteRequest(wire(first), first, undefined).initialSystemMessages;
	const before = rewrittenBody(wire(second), second, snapshot);
	const after = rewrittenBody(wire(third, "2026-12-25"), third, snapshot);
	assert.deepEqual(stripped(after).slice(0, stripped(before).length), stripped(before));
	assert.deepEqual(stripped(after).at(-1), { role: "system", content: "Today's date is 2026-12-25." });
	assert.equal(after.toString().match(/Today's date is 2026-12-25/g)?.length, 1);
});

test("a request that no longer matches Roam's history fails instead of guessing", () => {
	const frames = [user("Run it."), assistant("t1"), result("t1", "output")];
	assert.throws(() => rewrittenBody(wire(frames.slice(0, 1)), frames, undefined), /user messages/);
	const other = [user("Run it."), assistant("t1"), result("t9", "output")];
	assert.throws(() => rewrittenBody(wire(other), frames, undefined), /lost a tool_result/);
});

test("native tool changes keep the earlier request as a prefix", () => {
	const tools = [
		{ name: "mcp__pi__bash", input_schema: { type: "object" }, cache_control: marker },
		{ name: "__pi_deferred_placeholder__", input_schema: { type: "object" }, defer_loading: true },
	];
	const addition = [{ type: "tool_addition", tool: { type: "tool_reference", name: "mcp__pi__probe" } }];
	const first = [user("Run it.")];
	const second = [...first, assistant("t1"), result("t1", "output one")];
	const third = [...second, assistant("t2"), result("t2", "output two")];
	const snapshot = rewriteRequest(wire(first), first, undefined).initialSystemMessages;
	// The tool arrived after the first result: at the tail, then before the assistant that followed it.
	const before: NativeTranscriptPlan = { requestTools: tools, systemInjections: [{ beforeAssistant: null, content: addition }] };
	const later = [...tools, { name: "mcp__pi__probe", input_schema: { type: "object" }, defer_loading: true }];
	const after: NativeTranscriptPlan = { requestTools: later, systemInjections: [{ beforeAssistant: 1, content: addition }] };
	const one = rewrittenBody(wire(second), second, snapshot, before);
	const two = rewrittenBody(wire(third), third, snapshot, after);
	assert.deepEqual(stripped(two).slice(0, stripped(one).length), stripped(one));
	const payload = JSON.parse(two.toString());
	assert.deepEqual(payload.tools, later);
	const all = JSON.stringify(payload).match(/cache_control/g)?.length ?? 0;
	assert.ok(all <= 4, `${all} breakpoints`);
	assert.equal(JSON.stringify(payload.system).match(/cache_control/g)?.length, 1);
	assert.throws(
		() => rewrittenBody(wire(second), second, snapshot, { ...before, systemInjections: [{ beforeAssistant: 5, content: addition }] }),
		/assistant boundary/,
	);
});

test("a replayed history without a snapshot already has the layout of the next request", () => {
	// A session from before snapshots existed, or one that just switched models.
	const second = [user("Run it."), assistant("t1"), result("t1", "output one")];
	const third = [...second, assistant("t2"), result("t2", "output two")];
	const native: NativeTranscriptPlan = {
		requestTools: [{ name: "mcp__pi__bash", input_schema: { type: "object" }, cache_control: marker }],
		systemInjections: [],
	};
	for (const plan of [undefined, native]) {
		const { body: before, initialSystemMessages } = rewriteRequest(wire(second), second, undefined, plan);
		const after = rewrittenBody(wire(third), third, initialSystemMessages, plan);
		assert.deepEqual(stripped(after).slice(0, stripped(before).length), stripped(before));
		assert.equal(before.toString().match(/Today's date is/g)?.length, 1);
		assert.ok(markers(before) <= 2);
	}
});

test("system changes retain their order at each assistant boundary and after the date", () => {
	const frames = [user("Go"), assistant("a"), result("a", "one"), assistant("b"), result("b", "two")];
	const snapshot = rewriteRequest(wire([frames[0]!]), [frames[0]!], undefined).initialSystemMessages;
	const body = wire(frames, "2026-12-25");
	const change = (beforeAssistant: number | null, text: string) => ({
		beforeAssistant,
		content: [{ type: "text", text, cache_control: marker }],
	});
	const native = {
		requestTools: [],
		systemInjections: [change(1, "B"), change(null, "tail"), change(0, "A"), change(1, "C"), change(null, "end")],
	};
	const original = structuredClone({ native, snapshot });
	const [first, env, a, one, b, two, date] = messagesOf(rewrittenBody(body, frames, snapshot));
	const system = (text: string) => ({ role: "system", content: [{ type: "text", text }] });
	assert.deepEqual(messagesOf(rewrittenBody(body, frames, snapshot, native)), [
		first, env, system("A"), a, one, system("B"), system("C"), b, two, date, system("tail"), system("end"),
	]);
	assert.deepEqual({ native, snapshot }, original);
});

test("warm continuation checks assistant data but ignores block markers and restores the actual tool result", () => {
	const call = { type: "tool_use", id: "t", name: "tool", input: { cache_control: "argument" } };
	const reply: NativeFrame = { type: "assistant", message: { role: "assistant", content: [call] } };
	const frames = [user("Go"), reply, result("t", "actual")];
	const original = structuredClone(frames);
	const continuation = "this input";
	const token = { type: "text", text: continuation, cache_control: marker };
	const native = { requestTools: [], systemInjections: [] };
	const rewrite = (argument: string, consumed: boolean) => {
		const messages = [
			{ role: "user", content: [...frames[0]!.message.content, token] },
			{ role: "assistant", content: [{ ...call, input: { cache_control: argument }, cache_control: marker }] },
			{ role: "user", content: [...result("t", "denied").message.content, ...(consumed ? [token] : [])] },
		];
		return rewrittenBody(Buffer.from(JSON.stringify({ messages })), frames, undefined, native, continuation);
	};
	assert.throws(() => rewrite("argument", false), /did not consume/);
	assert.throws(() => rewrite("changed", true), /changed assistant history/);
	assert.deepEqual(messagesOf(rewrite("argument", true)), [
		frames[0]!.message,
		reply.message,
		{
			role: "user",
			content: [{ type: "tool_result", tool_use_id: "t", is_error: false, content: "actual", cache_control: marker }],
		},
	]);
	assert.deepEqual(frames, original);
});

test("nested images keep wire sizes, optional removal notes and only the appropriate scale notes", () => {
	const text = (value: string) => ({ type: "text", text: value });
	const image = (data: string) => ({ type: "image", source: { data } });
	const removed = text("[media removed: request limit.]");
	const scale = text("[Image: original 800x600]");
	const ownScale = text("[Image: original 900x700]");
	const tool = (content: unknown[]) => ({ type: "tool_result", tool_use_id: "t", content });
	const canonical = tool([image("old"), image("omitted"), text("caption"), image("one"), image("two"), ownScale]);
	const frame: NativeFrame = { type: "user", message: { role: "user", content: [canonical] } };
	const original = structuredClone(frame);
	const wireTool = tool([
		{ ...removed, cache_control: marker },
		text(reminder),
		image("small"),
		scale,
		{ type: "image", source: { data: "smaller", cache_control: marker } },
		scale,
	]);
	// No environment or native plan: keep the CLI marker even though its block was dropped.
	const content = [wireTool, { ...text(reminder), cache_control: marker }];
	const body = Buffer.from(JSON.stringify({ messages: [{ role: "user", content }] }));
	const expected = tool([removed, text("caption"), image("small"), scale, image("smaller"), ownScale]);
	assert.deepEqual(messagesOf(rewrittenBody(body, [frame], undefined)), [
		{ role: "user", content: [{ ...expected, cache_control: marker }] },
	]);
	assert.deepEqual(frame, original);
});

test("only the exact direct caller tag may be absent from a warm CLI's tool use", () => {
	const marker = "this turn";
	const thinking = { type: "thinking", thinking: "", signature: "signed" };
	const call = { type: "tool_use", id: "t", name: "test", input: { caller: "argument" } };
	const tagged = { ...call, caller: { type: "direct" } };
	const compare = (expected: object, actual: object, reasoning = thinking) => {
		const reply: NativeFrame = { type: "assistant", message: { role: "assistant", content: [thinking, expected] } };
		const frames = [user("test"), reply, result("t", "done")];
		const messages = [
			frames[0]!.message,
			{ role: "assistant", content: [reasoning, actual] },
			{ role: "user", content: [...frames[2]!.message.content, { type: "text", text: marker }] },
		];
		return rewrittenBody(Buffer.from(JSON.stringify({ messages })), frames, undefined, undefined, marker);
	};
	const wire = { ...call, cache_control: { type: "ephemeral" } };
	assert.doesNotThrow(() => compare(tagged, tagged));
	assert.deepEqual(compare(tagged, wire), compare(call, wire));
	for (const change of [
		{ input: {} },
		{ id: "another" },
		{ name: "another" },
		{ caller: { type: "other" } },
		{ caller: { type: "direct", extra: true } },
	]) {
		assert.throws(() => compare(tagged, { ...wire, ...change }), /changed assistant history/);
		assert.throws(() => compare({ ...tagged, ...change }, wire), /changed assistant history/);
	}
	assert.throws(() => compare(tagged, wire, { ...thinking, signature: "edited" }), /changed assistant history/);
});
