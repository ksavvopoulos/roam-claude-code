// A loopback stand-in for the Anthropic Messages API behind the turn relay.
// It never contacts a provider. It refuses requests that still contain the
// fake CLI's per-request account reminder, so every test also checks that the
// relay rebuilt user messages from Roam's history.
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";

export const LEAKED_REMINDER = "private-account-reminder";
// Anthropic's reply for a model without mid-conversation tool changes.
const NATIVE_REJECTION =
	"tool_addition/tool_removal requires a model that supports mid-conversation system content; this model does not";

interface Recorded {
	messages: { role: string; content: unknown }[];
}

function reply(res: ServerResponse, input: Recorded) {
	const last = JSON.stringify(input.messages.findLast((message) => message.role === "user")?.content ?? "");
	const tool = last.includes("simulate-tool");
	const replay = last.includes("tool_result");
	const text = replay ? (last.includes("4477") ? "roam-result-ok" : "wrong-tool-result") : "offline-ready";
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
	const emit = (type: string, fields: object = {}) =>
		res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
	const usage = { input_tokens: 10, output_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
	emit("message_start", {
		message: { id: "msg_1", type: "message", role: "assistant", model: "fixture", content: [], usage },
	});
	if (last.includes("simulate-flood")) {
		// Keep writing until the client goes away, so the relay hits backpressure.
		const delta = JSON.stringify({ type: "ping", padding: "x".repeat(64 * 1024) });
		const pump = () => {
			while (!res.destroyed && res.write(`event: ping\ndata: ${delta}\n\n`));
			if (!res.destroyed) res.once("drain", pump);
		};
		pump();
		return;
	}
	if (last.includes("simulate-hang")) {
		emit("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
		return;
	}
	emit("content_block_start", {
		index: 0,
		content_block: tool
			? { type: "tool_use", id: "call_1", name: "mcp__pi__codemode", input: {} }
			: { type: "text", text: "" },
	});
	emit("content_block_delta", {
		index: 0,
		delta: tool
			? { type: "input_json_delta", partial_json: JSON.stringify({ code: "console.log(121 * 37)" }) }
			: { type: "text_delta", text },
	});
	emit("content_block_stop", { index: 0 });
	emit("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage });
	emit("message_stop");
	res.end();
}

export async function startUpstream() {
	const requests: Recorded[] = [];
	const server = createServer(async (req, res) => {
		if (req.method !== "POST" || req.url?.split("?")[0] !== "/v1/messages") {
			res.writeHead(404).end();
			return;
		}
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = Buffer.concat(chunks).toString();
		const input = JSON.parse(body) as Recorded;
		requests.push(input);
		if (body.includes("reject-native") && body.includes("tool_addition")) {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: NATIVE_REJECTION } }));
			return;
		}
		if (body.includes(LEAKED_REMINDER)) {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "reminder leaked" } }));
			return;
		}
		reply(res, input);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Fixture has no port.");
	return {
		url: `http://127.0.0.1:${address.port}`,
		requests,
		close: () => {
			server.closeAllConnections();
			server.close();
		},
	};
}
