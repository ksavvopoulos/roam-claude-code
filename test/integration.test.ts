import assert from "node:assert/strict";
import test from "node:test";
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
import { startUpstream } from "./upstream.ts";

// Node's test runner isolates this file and the real session worker inherits this override.
process.env.ROAM_CLAUDE_BIN = fileURLToPath(new URL("./fake-claude.mjs", import.meta.url));
const upstream = await startUpstream();
process.env.ROAM_CLAUDE_UPSTREAM = upstream.url;
test.after(upstream.close);
const root = fileURLToPath(new URL("../", import.meta.url));

test("isolated Roam server: make provider, run a session and execute a tool in Roam", async (t) => {
	const server = await testServer({ plugins: [root, TEST_PLACES], idleMs: 3000 }, context);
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
	await client.root(
		async (ctx) => {
			const feed = withTicks(await ctx.get(AgentConversation, { session, conversation: ROOT_CONVERSATION }), "send");
			assert.ok(feed);
			await feed.submit({ parts: ["simulate-tool"], whenBusy: "steer", requestId: uuidv7() }, ctx);
			assert.ok(feed.view);
			const view = await until(
				feed.view,
				(value) => /roam-result-ok|wrong-tool-result|errorMessage/.test(JSON.stringify(value)),
				ctx,
			);
			assert.match(JSON.stringify(view), /roam-result-ok/);
		},
		withAbortSignal(AbortSignal.timeout(30_000), context),
	);
	assert.deepEqual(server.errors, []);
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
