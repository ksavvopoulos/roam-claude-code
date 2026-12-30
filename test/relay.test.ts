import assert from "node:assert/strict";
import test from "node:test";
import { RelayServer, TurnRelay, validUpstream } from "../transport/relay.ts";
import { startUpstream } from "./upstream.ts";

test("relays only to Anthropic or a loopback fixture", () => {
	assert.equal(validUpstream("https://api.anthropic.com").host, "api.anthropic.com");
	assert.equal(validUpstream("http://127.0.0.1:9").port, "9");
	for (const url of [
		"http://api.anthropic.com",
		"https://example.com",
		"http://10.0.0.1:80",
		"https://user:pw@api.anthropic.com",
		"https://api.anthropic.com/?x=1",
	]) {
		assert.throws(() => validUpstream(url), /upstream/, url);
	}
});

test("forwards one rewritten request, captures it, and refuses the rest", async (t) => {
	const upstream = await startUpstream();
	t.after(upstream.close);
	const events: string[] = [];
	const listener = new RelayServer();
	const relay = new TurnRelay(
		upstream.url,
		(body) => ({ body: Buffer.from(body.toString().replace("draft", "rewritten")) }),
		(event) => events.push(event.type),
	);
	t.after(() => listener.close());
	const base = await listener.start();
	listener.begin(relay);
	const post = (url: string, headers: Record<string, string> = {}) =>
		fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json", ...headers },
			body: JSON.stringify({ messages: [{ role: "user", content: "draft" }] }),
		});

	assert.equal((await post(`${base.replace(/turn\/.*/u, "turn/guess")}/v1/messages`)).status, 404);
	assert.equal((await post(`${base}/v1/messages`, { origin: "https://example.com" })).status, 404);
	const first = await post(`${base}/v1/messages`);
	assert.equal(first.status, 200);
	await first.text();
	await relay.settled();
	assert.equal(relay.capture.complete, true);
	assert.deepEqual(relay.capture.message?.content, [{ type: "text", text: "offline-ready" }]);
	assert.deepEqual(upstream.requests[0]?.messages, [{ role: "user", content: "rewritten" }]);
	assert.ok(events.includes("message_stop"));

	const second = await post(`${base}/v1/messages`);
	assert.equal(second.status, 400);
	await second.text();
	assert.equal(relay.denied, 1);
	listener.end();
	assert.equal((await post(`${base}/v1/messages`)).status, 400);
	assert.equal(upstream.requests.length, 1);
	const next = new TurnRelay(upstream.url, (body) => ({ body }), () => {});
	listener.begin(next);
	const third = await post(`${base}/v1/messages`);
	assert.equal(third.status, 200);
	await third.text();
	await next.settled();
	assert.equal(next.capture.complete, true);
	assert.equal(next.denied, 0);
	assert.equal(upstream.requests.length, 2);
});

test("a request that cannot be rewritten is not forwarded", async (t) => {
	const upstream = await startUpstream();
	t.after(upstream.close);
	const listener = new RelayServer();
	const relay = new TurnRelay(
		upstream.url,
		() => {
			throw new Error("mismatch");
		},
		() => {},
	);
	t.after(() => listener.close());
	const base = await listener.start();
	listener.begin(relay);
	const response = await fetch(`${base}/v1/messages`, { method: "POST", body: "{}" });
	assert.equal(response.status, 400);
	await response.text();
	await relay.settled();
	assert.equal(relay.mismatch, true);
	assert.equal(upstream.requests.length, 0);
});

test("closes after Claude Code disconnects in the middle of a stream", async (t) => {
	const upstream = await startUpstream();
	t.after(upstream.close);
	const listener = new RelayServer();
	const relay = new TurnRelay(upstream.url, (body) => ({ body }), () => {});
	const base = await listener.start();
	listener.begin(relay);
	const client = new AbortController();
	const response = await fetch(`${base}/v1/messages`, {
		method: "POST",
		body: JSON.stringify({ messages: [{ role: "user", content: "simulate-flood" }] }),
		signal: client.signal,
	});
	await response.body?.getReader().read();
	client.abort();
	await new Promise((resolve) => setTimeout(resolve, 200));
	const closed = await Promise.race([
		listener.close().then(() => "closed"),
		new Promise((resolve) => setTimeout(() => resolve("stuck"), 5000)),
	]);
	assert.equal(closed, "closed");
});
