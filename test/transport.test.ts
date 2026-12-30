import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	cleanupSessionResources,
	isRetryableAssistantError,
	type Message,
	normalizeContext,
	type SimpleStreamOptions,
} from "@earendil-works/pi-roam/v1/worker";
import { FALLBACK_MODELS } from "../models.ts";
import { accumulate, emptyStats, type PerformanceStats } from "../performance.ts";
import { isSubscription } from "../transport/login.ts";
import { claudeStream } from "../transport/stream.ts";
import { startUpstream } from "./upstream.ts";

process.env.ROAM_CLAUDE_BIN = fileURLToPath(new URL("./fake-claude.mjs", import.meta.url));
process.env.ANTHROPIC_API_KEY = "must-not-inherit";
process.env.CLAUDE_CODE_OAUTH_TOKEN = "must-not-inherit";
process.env.ANTHROPIC_BASE_URL = "https://example.invalid";
const upstream = await startUpstream();
process.env.ROAM_CLAUDE_UPSTREAM = upstream.url;
test.after(upstream.close);
const inventory = fileURLToPath(new URL("../transport/inert-mcp.mjs", import.meta.url));
const generate = (text: string, lifetime = new AbortController(), signal?: AbortSignal) =>
	claudeStream(inventory, lifetime.signal)(
		FALLBACK_MODELS[0]!,
		normalizeContext({ messages: [{ role: "user", content: text, timestamp: 0 }] }),
		{ signal, timeoutMs: 5000 },
	);

test("requires Claude subscription authentication, not an API key or third-party account", () => {
	const base = { loggedIn: true, authMethod: "claude.ai", subscriptionType: "team" };
	for (const subscriptionType of ["pro", "max", "team"]) assert.ok(isSubscription({ ...base, subscriptionType }));
	for (const account of [
		null,
		{},
		{ ...base, loggedIn: false },
		{ ...base, subscriptionType: "unknown" },
		{ ...base, authMethod: "api_key" },
		{ ...base, apiProvider: "bedrock" },
	])
		assert.ok(!isSubscription(account));
});

test("streams text with usage and does not inherit credentials", async () => {
	const stream = generate("test");
	const events: string[] = [];
	for await (const event of stream) events.push(event.type);
	assert.deepEqual(events, ["start", "text_start", "text_delta", "text_end", "done"]);
	const result = await stream.result();
	assert.equal(result.usage.totalTokens, 13);
	assert.equal(result.stopReason, "stop");
});

test("overage is a non-retryable billing error", async () => {
	const result = await generate("simulate-overage").result();
	assert.equal(result.stopReason, "error");
	assert.match(result.errorMessage!, /billing/);
	assert.equal(isRetryableAssistantError(result), false);
});

test("malformed CLI output stays out of the transcript", async () => {
	const result = await generate("simulate-malformed").result();
	assert.equal(result.stopReason, "error");
	assert.doesNotMatch(JSON.stringify(result), /private-bogus-output/);
});

for (const source of ["request", "plugin"]) {
	test(`aborts a running CLI on ${source} cancellation`, async () => {
		const request = new AbortController();
		const lifetime = new AbortController();
		const stream = generate("simulate-hang", lifetime, request.signal);
		for await (const event of stream) {
			if (event.type === "text_start") (source === "request" ? request : lifetime).abort();
		}
		assert.equal((await stream.result()).stopReason, "aborted");
	});
}

test("falls back to collapsed tool changes when the model refuses the native form", async () => {
	const tool = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } });
	const answer = await generate("first").result();
	const seen = upstream.requests.length;
	const context = normalizeContext({
		messages: [
			{ role: "system", content: "prompt", toolsAdded: [tool("bash")], timestamp: 0 },
			{ role: "user", content: "first", timestamp: 1 },
			answer,
			{ role: "system", content: "", toolsAdded: [tool("probe")], timestamp: 2 },
			{ role: "user", content: "reject-native", timestamp: 3 },
		],
	});
	const result = await claudeStream(inventory, new AbortController().signal)(FALLBACK_MODELS[0]!, context, {
		timeoutMs: 5000,
	}).result();
	assert.equal(result.stopReason, "stop", result.errorMessage);
	const [refused, collapsed] = upstream.requests.slice(seen) as { tools?: { name: string }[] }[];
	assert.ok(JSON.stringify(refused).includes("tool_addition"));
	assert.ok(refused?.tools?.some((entry) => entry.name === "mcp__pi__probe"));
	assert.ok(collapsed && !JSON.stringify(collapsed).includes("tool_addition"));
});

const user = (content: string): Message => ({ role: "user", content, timestamp: 0 });
function conversation(lifetime: AbortSignal) {
	const stream = claudeStream(inventory, lifetime);
	return (messages: Message[], options: SimpleStreamOptions = {}) =>
		stream(FALLBACK_MODELS[0]!, normalizeContext({ messages }), {
			sessionId: "main",
			timeoutMs: 5000,
			...options,
		});
}

const lastPid = () => upstream.pids.at(-1)!;

test("same CLI continues several turns; no markers or stale events reach the model", async (t) => {
	const ask = conversation(t.signal);
	const first = await ask([user("one")]).result();
	const pid = lastPid();
	const next = [user("one"), first, user("two")];
	const second = await ask(next).result();
	const third = await ask([...next, second, user("three")]).result();
	assert.equal(third.stopReason, "stop", third.errorMessage);
	assert.deepEqual(upstream.pids.slice(-3), [pid, pid, pid]);
	assert.deepEqual(third.content, first.content);
	const users = upstream.requests.at(-1)!.messages.filter((message) => message.role === "user");
	const texts = users.map(({ content }) => (content as { text: string }[]).map((block) => block.text));
	assert.deepEqual(texts, [["one"], ["two"], ["three"]]);
});

test("a different session, edited history or launch options require fresh processes", async (t) => {
	const ask = conversation(t.signal);
	const first = await ask([user("one")]).result();
	const original = lastPid();
	const next = [user("one"), first, user("two")];
	await ask(next, { sessionId: "other" }).result();
	assert.notEqual(lastPid(), original);
	const edited = [user("edited"), first, user("two")];
	const second = await ask(edited).result();
	const replacement = lastPid();
	assert.notEqual(replacement, original);
	assert.ok(JSON.stringify(upstream.requests.at(-1)).includes("edited"));
	await ask([...edited, second, user("three")], { maxTokens: 1234 }).result();
	assert.notEqual(lastPid(), replacement);
});

test("one-shot requests and concurrent forks cannot overwrite the session's CLI", async (t) => {
	const ask = conversation(t.signal);
	const first = await ask([user("one")]).result();
	const pid = lastPid();
	const next = [user("one"), first, user("two")];
	for (const options of [{ sessionId: undefined }, { disableContinuation: true }]) {
		await ask(next, options).result();
		assert.notEqual(lastPid(), pid);
	}
	const [second, fork] = await Promise.all([
		ask(next).result(),
		ask([user("one"), first, user("fork")]).result(),
	]);
	assert.equal(second.stopReason, "stop", second.errorMessage);
	assert.equal(fork.stopReason, "stop", fork.errorMessage);
	assert.equal(new Set(upstream.pids.slice(-2)).size, 2);
	await ask([...next, second, user("three")]).result();
	assert.equal(lastPid(), pid);
});

for (const failure of ["exit", "stale", "divergence"]) {
	test(`warm ${failure}: replay once on a fresh process before forwarding`, async (t) => {
		const ask = conversation(t.signal);
		const first = await ask([user("one")]).result();
		const pid = lastPid();
		const count = upstream.requests.length;
		const second = await ask([user("one"), first, user(`simulate-${failure}`)]).result();
		assert.equal(second.stopReason, "stop", second.errorMessage);
		assert.equal(upstream.requests.length, count + 1);
		assert.notEqual(lastPid(), pid);
	});
}

test("a failed warm process never replays an already forwarded generation", async (t) => {
	const ask = conversation(t.signal);
	const first = await ask([user("one")]).result();
	const count = upstream.requests.length;
	const second = await ask([user("one"), first, user("simulate-after-forward")]).result();
	assert.equal(second.stopReason, "error");
	assert.equal(upstream.requests.length, count + 1);
});

test("cancel a warm generation and replay cleanly next time", async (t) => {
	const ask = conversation(t.signal);
	const first = await ask([user("one")]).result();
	const pid = lastPid();
	const controller = new AbortController();
	const pending = ask([user("one"), first, user("simulate-hang")], { signal: controller.signal });
	for await (const event of pending) {
		if (event.type === "text_start") controller.abort();
	}
	assert.equal((await pending.result()).stopReason, "aborted");
	assert.equal(lastPid(), pid);
	const retry = await ask([user("one"), first, user("retry")]).result();
	assert.equal(retry.stopReason, "stop", retry.errorMessage);
	assert.notEqual(lastPid(), pid);
});

async function assertExited(pid: number) {
	assert.ok(Number.isInteger(pid) && pid > 0);
	for (let i = 0; i < 100; i++) {
		try {
			process.kill(pid, 0);
		} catch (error) {
			assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	assert.fail("CLI process not reaped");
}

test("eviction, session cleanup and plugin shutdown reap idle children", async (t) => {
	const lifetime = new AbortController();
	t.after(() => lifetime.abort());
	const ask = conversation(lifetime.signal);
	for (const sessionId of ["a", "b", "c"]) await ask([user("one")], { sessionId }).result();
	const [a, b, c] = upstream.pids.slice(-3);
	await assertExited(a!);
	cleanupSessionResources("b");
	await assertExited(b!);
	process.kill(c!, 0);
	lifetime.abort();
	await assertExited(c!);
});

test("an idle CLI expires after five minutes", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const ask = conversation(t.signal);
	const first = await ask([user("one")]).result();
	assert.equal(first.stopReason, "stop", first.errorMessage);
	const pid = lastPid();
	process.kill(pid, 0);
	t.mock.timers.tick(300_000);
	t.mock.timers.reset();
	await assertExited(pid);
});

test("inline tool definitions have an independent, remembered fallback", async (t) => {
	const ask = conversation(t.signal);
	const original = { name: "read", description: "original", parameters: { type: "object", properties: {} } };
	const replacement = { ...original, description: "changed" };
	const initial: Message[] = [
		{ role: "system", content: "prompt", toolsAdded: [original], timestamp: 0 },
		user("one"),
	];
	const first = await ask(initial).result();
	const firstRequest = upstream.requests.at(-1) as { tools?: unknown };
	const changed: Message[] = [
		...initial,
		first,
		{ role: "system", content: "", toolsRemoved: [{ name: "read" }], toolsAdded: [replacement], timestamp: 2 },
	];
	const accepted = await ask([...changed, user("now")]).result();
	assert.equal(accepted.stopReason, "stop", accepted.errorMessage);
	assert.match(upstream.betas.at(-1)!, /inline-tools/);
	const nextRequest = upstream.requests.at(-1) as { tools?: unknown; messages: unknown[] };
	assert.deepEqual(nextRequest.tools, firstRequest.tools);
	assert.match(JSON.stringify(nextRequest.messages), /tool_definition.*changed/);
	const seen = upstream.requests.length;
	const refused = await ask([...changed, user("reject-native")]).result();
	assert.equal(refused.stopReason, "stop", refused.errorMessage);
	assert.equal(upstream.requests.length, seen + 2);
	assert.doesNotMatch(JSON.stringify(upstream.requests.at(-1)), /tool_definition/);
	const remembered = await ask([...changed, user("reject-native again")]).result();
	assert.equal(remembered.stopReason, "stop", remembered.errorMessage);
	assert.equal(upstream.requests.length, seen + 3);
	await ask(initial).result();
	assert.match(upstream.betas.at(-1)!, /mid-conversation-tool-changes/);
});

test("performance counters separate retries from completions and never include private content", async (t) => {
	const samples: PerformanceStats[] = [];
	const run = claudeStream(inventory, t.signal, (sample) => samples.push(sample));
	const ask = (messages: Message[]) =>
		run(FALLBACK_MODELS[0]!, normalizeContext({ messages }), { sessionId: "private-id", timeoutMs: 5000 }).result();
	const first = await ask([user("private-project")]);
	const history = [user("private-project"), first, user("simulate-stale simulate-cache")];
	const second = await ask(history);
	assert.equal(second.stopReason, "stop", second.errorMessage);
	const failed = await ask([...history, second, user("simulate-overage")]);
	assert.equal(failed.stopReason, "error");
	assert.equal(samples.length, 3);
	const totals = samples.reduce(accumulate, emptyStats());
	assert.equal(totals.completed, 2);
	assert.equal(totals.failed, 1);
	assert.equal(totals.cold, 1);
	assert.equal(totals.fallback, 1);
	assert.equal(totals.warm, 0);
	assert.equal(totals.authCount, 3);
	assert.equal(totals.launches, 2);
	assert.equal(totals.rewriteCount, 3);
	assert.equal(totals.firstTokenCount, 2);
	assert.equal(totals.coldFirstCount, 1);
	assert.equal(totals.warmFirstCount, 0);
	assert.equal(totals.reasoningOutput, 0);
	assert.equal(totals.lastInput, 100);
	assert.equal(totals.lastWindow, FALLBACK_MODELS[0]!.contextWindow);
	assert.equal(totals.input, 20);
	assert.equal(totals.cacheWrite, 20);
	assert.equal(totals.cacheRead, 70);
	assert.equal(totals.output, 6);
	assert.ok(samples.every((sample) => Object.values(sample).every((n) => Number.isFinite(n) && n >= 0)));
	assert.doesNotMatch(JSON.stringify(samples), /private|simulate|offline-ready/);
});

test("large parallel tool results count once, stay intact and are not counted on replay", async (t) => {
	const samples: PerformanceStats[] = [];
	const run = claudeStream(inventory, t.signal, (sample) => samples.push(sample));
	const model = { ...FALLBACK_MODELS[0]!, id: "claude-opus-5-5" };
	const ask = (messages: Message[]) => run(model, normalizeContext({ messages }), { sessionId: "batch" }).result();
	const first = await ask([user("start")]);
	const batch = ["simulate-cache simulate-thinking 4477", "private-output"].map((s) => s.padEnd(16_000, "!"));
	const messages: Message[] = [
		user("start"),
		{
			...first,
			stopReason: "toolUse",
			content: batch.map((_, i) => ({ type: "toolCall", id: `c${i}`, name: "probe", arguments: {} })),
		},
		...batch.map((text, i): Message => ({
			role: "toolResult",
			toolName: "probe",
			toolCallId: `c${i}`,
			content: [{ type: "text", text }],
			isError: false,
			timestamp: 1,
		})),
	];
	const answer = await ask(messages);
	assert.equal(answer.stopReason, "stop", answer.errorMessage);
	const wire = JSON.stringify(upstream.requests.at(-1));
	assert.ok(batch.every((text) => wire.includes(text)));
	const followUp = await ask([...messages, answer, user("simulate-cache")]);
	assert.equal(followUp.stopReason, "stop", followUp.errorMessage);
	const totals = samples.reduce(accumulate, emptyStats());
	assert.equal(totals.toolResults, 2);
	assert.equal(totals.toolChars, 32_000);
	assert.equal(totals.largestToolChars, 16_000);
	assert.equal(totals.largestBatchChars, 32_000);
	assert.equal(totals.toolBatches, 1);
	assert.equal(totals.largeBatches, 1);
	assert.equal(totals.cacheWrite, 40);
	assert.equal(totals.largeBatchWrites, 20);
	assert.equal(totals.reasoning, 2);
	assert.equal(totals.reasoningOutput, 3);
	assert.equal(totals.output, 9);
	assert.doesNotMatch(JSON.stringify(samples), /simulate|private|probe/);
});

test("streamed tool arguments preserve all fragments, including nested braces and trailing whitespace", async () => {
	const stream = generate("simulate-fragments");
	const deltas: string[] = [];
	for await (const event of stream) {
		if (event.type === "toolcall_delta") deltas.push(event.delta);
	}
	const answer = await stream.result();
	assert.equal(answer.stopReason, "toolUse", answer.errorMessage);
	assert.equal(deltas.length, 5);
	assert.equal(deltas.join(""), '{"code":"}fragment","nested":{"ok":true}} \n');
	const call = answer.content.at(-1);
	assert.ok(call?.type === "toolCall");
	assert.deepEqual(call.arguments, { code: "}fragment", nested: { ok: true } });
});
