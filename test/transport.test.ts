import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isRetryableAssistantError, normalizeContext } from "@earendil-works/pi-roam/v1/worker";
import { FALLBACK_MODELS } from "../models.ts";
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
