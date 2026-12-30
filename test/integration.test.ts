// Exercise a source-only install. With npm ci, the test runner's copy of
// Pi Roam lives inside this checkout. Its built-in plugin contracts must
// resolve from the host, not from a nested node_modules in the plugin root.
import assert from "node:assert/strict";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
	BACKGROUND_CONTEXT as context,
	sessionOf,
	until,
	uuidv7,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import type { ModelId } from "@earendil-works/pi-roam/v1/providers";
import { makeThing, makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { owner, Place, person, ROOT_CONVERSATION, TEST_PLACES, testServer } from "@earendil-works/pi-roam/v1/testing";
import { ClaudeCode } from "../contract.ts";
import { ClaudePerformance, emptyStats } from "../performance.ts";
import { startUpstream } from "./upstream.ts";

// Node's test runner isolates this file and the real session worker inherits this override.
process.env.ROAM_CLAUDE_BIN = fileURLToPath(new URL("./fake-claude.mjs", import.meta.url));
const upstream = await startUpstream();
process.env.ROAM_CLAUDE_UPSTREAM = upstream.url;
test.after(upstream.close);
const root = fileURLToPath(new URL("../", import.meta.url));

test("isolated Roam server: make provider, run a session and execute a tool in Roam", async (t) => {
	const plugin = await mkdtemp(join(tmpdir(), "roam-provider-"));
	test.after(() => rm(plugin, { recursive: true, force: true }));
	await cp(root, plugin, {
		recursive: true,
		filter: (path) => {
			const name = relative(root, path);
			return !name || name === "transport" || /\.(?:tsx?|mjs|css)$/.test(name) || ["package.json", "plugin.json"].includes(name);
		},
	});
	const server = await testServer({ plugins: [plugin, TEST_PLACES], idleMs: 1200 }, context);
	t.after(() => server.close(context));
	const page = await fetch(`http://127.0.0.1:${server.port}/`);
	assert.equal(page.status, 200);
	await page.text();
	const me = await owner(server, context);
	const by = { kind: "person", person: me.person } as const;
	const { workspace, session } = await server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const pi = await things.pi({}, ctx);
		await assert.rejects(
			makeThing(things, ClaudeCode, { workspace: pi, name: "Blocked", input: {}, by }, ctx),
			/not Global/,
		);
		const { workspace } = await makeWorkspace(
			things,
			Place,
			{ workspace: pi, name: "Sandbox", input: { private: true }, by },
			ctx,
		);
		const { thing } = await makeThing(things, ClaudeCode, { workspace, name: "Claude Code", input: {}, by }, ctx);
		const made = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace,
				name: "Test",
				by,
				input: {
					model: { provider: thing, model: "claude-opus-5-5" as ModelId, thinking: "off" },
					shared: false,
					location: null,
				},
			},
			ctx,
		);
		return { workspace, session: sessionOf(made.workspace) };
	}, context);
	const client = await server.client(me, context);
	const recorded = await client.root(
		async (ctx) => {
			const feed = withTicks(await ctx.get(AgentConversation, { session, conversation: ROOT_CONVERSATION }), "send");
			assert.ok(feed);
			const panel = withTicks(await ctx.get(ClaudePerformance, { session }), "configure");
			assert.ok(panel?.stats);
			assert.deepEqual(panel.stats.value, emptyStats());
			await feed.submit({ parts: ["simulate-tool"], whenBusy: "steer", requestId: uuidv7() }, ctx);
			assert.ok(feed.view);
			const view = await until(
				feed.view,
				(value) => /roam-result-ok|wrong-tool-result|errorMessage/.test(JSON.stringify(value)),
				ctx,
			);
			assert.match(JSON.stringify(view), /roam-result-ok/);
			const stats = await until(panel.stats, (snapshot) => snapshot.completed >= 2, ctx);
			assert.equal(stats.warm, 1);
			assert.equal(stats.cold, 1);
			assert.equal(stats.launches, 1);
			assert.equal(stats.authCount, 2);
			assert.equal(stats.firstTokenCount, 2);
			assert.equal(stats.coldFirstCount, 1);
			assert.equal(stats.warmFirstCount, 1);
			assert.equal(stats.warmFirstMs + stats.coldFirstMs, stats.firstTokenMs);
			assert.equal(stats.toolBatches, 1);
			assert.equal(stats.warmToolBatches, 1);
			assert.equal(stats.largeBatches, 0);
			assert.equal(stats.largestBatchChars, stats.toolChars);
			assert.equal(stats.input, 20);
			assert.equal(stats.output, 6);
			assert.equal(stats.toolResults, 1);
			assert.ok(stats.toolChars >= 4);
			assert.ok(Object.values(stats).every((n) => Number.isFinite(n) && n >= 0));
			return stats;
		},
		withAbortSignal(AbortSignal.timeout(30_000), context),
	);
	assert.deepEqual(server.errors, []);
	assert.equal(upstream.pids.length, 2);
	assert.equal(upstream.pids[0], upstream.pids[1], "Roam should reuse the CLI across a tool call");
	// Let the worker really go away. Reading the panel in a fresh worker must
	// restore exactly the same counters without starting a model generation.
	const deadline = AbortSignal.timeout(15_000);
	while ((await server.workers(context))[session]) await sleep(100, undefined, { signal: deadline });
	await client.root(
		async (ctx) => {
			const panel = withTicks(await ctx.get(ClaudePerformance, { session }), "configure");
			assert.ok(panel?.stats);
			assert.deepEqual(panel.stats.value, recorded);
		},
		withAbortSignal(AbortSignal.timeout(15_000), context),
	);
	assert.equal(upstream.pids.length, 2);
	await person(server, { name: "Guest", in: [workspace] }, context);
	await client.root(
		async (ctx) => {
			const feed = withTicks(await ctx.get(AgentConversation, { session, conversation: ROOT_CONVERSATION }), "send");
			assert.ok(feed?.view);
			await feed.submit({ parts: ["blocked after sharing"], whenBusy: "followUp", requestId: uuidv7() }, ctx);
			const view = await until(
				feed.view,
				(value) => /single-user|offline-ready|errorMessage/.test(JSON.stringify(value)),
				ctx,
			);
			assert.match(JSON.stringify(view), /single-user/);
		},
		withAbortSignal(AbortSignal.timeout(20_000), context),
	);
	await assert.rejects(
		server.host.root(async (ctx) => {
			const things = await ctx.get(Things, {});
			await makeThing(things, ClaudeCode, { workspace, name: "Blocked", input: {}, by }, ctx);
		}, context),
		/single-user/,
	);
});
