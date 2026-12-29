import assert from "node:assert/strict";
import test from "node:test";
import type { NativeFrame } from "../transport/native-types.ts";
import type { NativeTranscriptPlan } from "../transport/transcript.ts";
import { deriveInitialSystemMessages, rewriteRequest, withoutCacheControl } from "../transport/rewrite.ts";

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

	const snapshot = deriveInitialSystemMessages(wire(first));
	assert.ok(snapshot);
	const requests = [
		rewriteRequest(wire(first), first, undefined),
		rewriteRequest(wire(second), second, snapshot),
		rewriteRequest(wire(third), third, snapshot),
		rewriteRequest(wire(fourth), fourth, snapshot),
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
	const snapshot = deriveInitialSystemMessages(wire(first));
	const before = rewriteRequest(wire(second), second, snapshot);
	const after = rewriteRequest(wire(third, "2026-12-25"), third, snapshot);
	assert.deepEqual(stripped(after).slice(0, stripped(before).length), stripped(before));
	assert.deepEqual(stripped(after).at(-1), { role: "system", content: "Today's date is 2026-12-25." });
	assert.equal(after.toString().match(/Today's date is 2026-12-25/g)?.length, 1);
});

test("a request that no longer matches Roam's history fails instead of guessing", () => {
	const frames = [user("Run it."), assistant("t1"), result("t1", "output")];
	assert.throws(() => rewriteRequest(wire(frames.slice(0, 1)), frames, undefined), /user messages/);
	const other = [user("Run it."), assistant("t1"), result("t9", "output")];
	assert.throws(() => rewriteRequest(wire(other), frames, undefined), /lost a tool_result/);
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
	const snapshot = deriveInitialSystemMessages(wire(first));
	// The tool arrived after the first result: at the tail, then before the assistant that followed it.
	const before: NativeTranscriptPlan = { requestTools: tools, systemInjections: [{ beforeAssistant: null, content: addition }] };
	const later = [...tools, { name: "mcp__pi__probe", input_schema: { type: "object" }, defer_loading: true }];
	const after: NativeTranscriptPlan = { requestTools: later, systemInjections: [{ beforeAssistant: 1, content: addition }] };
	const one = rewriteRequest(wire(second), second, snapshot, before);
	const two = rewriteRequest(wire(third), third, snapshot, after);
	assert.deepEqual(stripped(two).slice(0, stripped(one).length), stripped(one));
	const payload = JSON.parse(two.toString());
	assert.deepEqual(payload.tools, later);
	const all = JSON.stringify(payload).match(/cache_control/g)?.length ?? 0;
	assert.ok(all <= 4, `${all} breakpoints`);
	assert.equal(JSON.stringify(payload.system).match(/cache_control/g)?.length, 1);
	assert.throws(
		() => rewriteRequest(wire(second), second, snapshot, { ...before, systemInjections: [{ beforeAssistant: 5, content: addition }] }),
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
		const before = rewriteRequest(wire(second), second, undefined, plan);
		const after = rewriteRequest(wire(third), third, deriveInitialSystemMessages(wire(second)), plan);
		assert.deepEqual(stripped(after).slice(0, stripped(before).length), stripped(before));
		assert.equal(before.toString().match(/Today's date is/g)?.length, 1);
		assert.ok(markers(before) <= 2);
	}
});
