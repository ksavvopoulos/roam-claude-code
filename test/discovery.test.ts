import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isModelRoute, modelsFromDiscovery } from "../models.ts";
import { discoverModels, parseCatalog } from "../transport/discovery.ts";
import { checkLogin } from "../transport/login.ts";

process.env.ROAM_CLAUDE_BIN = fileURLToPath(new URL("./fake-claude.mjs", import.meta.url));

test("one initialize frame discovers a deduplicated pin and retains session aliases", async () => {
	const models = await discoverModels(await checkLogin());
	assert.deepEqual(
		models.map(({ id, name }) => [id, name]),
		[
			["default", "Claude Code · Default (Opus 5.5)"],
			["claude-opus-5-5", "Claude Code · Opus 5.5"],
			["opus", "Claude Code · Opus 5.5 (auto)"],
		],
	);
	assert.ok(models.every((item) => item.contextWindow === 400_000 && isModelRoute(item.id)));
});

test("1M variants retain their CLI suffix; standard and expanded routes stay distinct", () => {
	const models = modelsFromDiscovery([
		{ value: "opus[1m]", resolvedModel: "claude-opus-5-5" },
		{ value: "claude-opus-5-5" },
		{ value: "default", resolvedModel: "claude-opus-5-5[1m]" },
		{ value: "claude-fable-5-2[1m]", resolvedModel: "claude-fable-5-2" },
		{ value: "sonnet", resolvedModel: "claude-sonnet-5", description: "Sonnet 5 with 1M context" },
	]);
	const limits = Object.fromEntries(models.map((item) => [item.id, item.contextWindow]));
	assert.equal(limits["claude-opus-5-5"], 400_000);
	assert.equal(limits["claude-opus-5-5[1m]"], 1_000_000);
	assert.equal(limits.default, 1_000_000);
	assert.equal(limits.opus, 400_000);
	assert.equal(limits["claude-fable-5-2[1m]"], 1_000_000);
	assert.equal(limits["claude-sonnet-5[1m]"], 1_000_000);
	assert.ok(models.every((item) => isModelRoute(item.id)));
});

test("Claude 5 and later compact at 400K; older and unknown models stay at 200K", () => {
	const models = modelsFromDiscovery([
		{ value: "opus", resolvedModel: "claude-opus-5-6" },
		{ value: "sonnet", resolvedModel: "claude-sonnet-4-6" },
		{ value: "claude-haiku-4-5-20251001" },
		{ value: "claude-future-7-2" },
		{ value: "haiku" },
	]);
	assert.deepEqual(Object.fromEntries(models.map((item) => [item.id, item.contextWindow])), {
		opus: 400_000,
		"claude-opus-5-6": 400_000,
		sonnet: 200_000,
		"claude-sonnet-4-6": 200_000,
		"claude-haiku-4-5-20251001": 200_000,
		"claude-future-7-2": 200_000,
		haiku: 200_000,
	});
});

test("new families, dates and effort levels come from each fresh catalog", () => {
	const [future, dated] = modelsFromDiscovery([
		{
			value: "future",
			resolvedModel: "claude-future-7-2",
			supportsEffort: true,
			supportedEffortLevels: ["high", "max"],
			supportsThinkingOff: false,
		},
		{ value: "claude-haiku-4-5-20251001" },
	]);
	assert.equal(future?.name, "Claude Code · Future 7.2");
	assert.deepEqual(future?.thinkingLevelMap, {
		off: null,
		minimal: null,
		low: null,
		medium: null,
		high: "high",
		xhigh: null,
		max: "max",
	});
	assert.equal(dated?.name, "Claude Code · Haiku 4.5 (20251001)");
	assert.equal(dated?.reasoning, false);
});

test("discovery rejects unsafe routes, unrelated control replies and malformed entries", () => {
	for (const id of [
		"--help",
		"other",
		"claude-",
		"claude-opus-5-5 --help",
		"claude-opus-5-5[2m]",
		"claude-opus-5-5\n",
	]) {
		assert.equal(isModelRoute(id), false);
		assert.deepEqual(modelsFromDiscovery([{ value: id }, { value: "future", resolvedModel: id }]), []);
	}
	const response = { request_id: "other", subtype: "success", response: { models: [{ value: "opus" }] } };
	assert.deepEqual(parseCatalog(JSON.stringify({ type: "control_response", response }), "wanted"), []);
	assert.deepEqual(
		modelsFromDiscovery([null, {}, false, { value: 123 }, { value: "--help", resolvedModel: "claude-opus-5-5" }]),
		[],
	);
});

test("an aborted catalog check never becomes a fallback refresh", async () => {
	await assert.rejects(discoverModels(await checkLogin(), AbortSignal.abort()), { name: "AbortError" });
});
