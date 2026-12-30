// A loopback relay between one Claude Code process and Anthropic. Each turn
// forwards at most one Messages request, lets the plugin rewrite that request first (so
// Claude Code's per-request additions cannot break the prompt cache), and
// captures the streamed response before Claude Code processes it.
//
// Authenticated request headers pass through this process transiently. They
// are never stored, logged or included in errors.
//
// Only the listening socket and private path survive between generations.
import { randomBytes } from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";
import type { AddressInfo } from "node:net";
import type { AnthropicStreamEvent, NativeMessage } from "./native-types.ts";
import type { RewrittenRequest } from "./rewrite.ts";

export const ANTHROPIC_UPSTREAM = "https://api.anthropic.com";

export class AnthropicCapture {
	message?: NativeMessage;
	complete = false;
	/** Error reported inside an otherwise successful (HTTP 200) event stream. */
	error?: string;
	private pending = "";
	private readonly decoder = new TextDecoder();
	private readonly argumentsByIndex = new Map<number, string>();
	private readonly onEvent?: (event: AnthropicStreamEvent) => void;

	constructor(onEvent?: (event: AnthropicStreamEvent) => void) {
		this.onEvent = onEvent;
	}

	feed(chunk: Uint8Array): void {
		this.pending += this.decoder.decode(chunk, { stream: true });
		this.consumeFrames();
	}

	finish(): void {
		this.pending += this.decoder.decode();
		this.consumeFrames();
	}

	private consumeFrames(): void {
		for (;;) {
			const match = /\r?\n\r?\n/u.exec(this.pending);
			if (!match) return;
			const frame = this.pending.slice(0, match.index);
			this.pending = this.pending.slice(match.index + match[0].length);
			const data = frame
				.split(/\r?\n/u)
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).trimStart())
				.join("\n");
			if (!data || data === "[DONE]") continue;
			const event = JSON.parse(data) as AnthropicStreamEvent;
			this.apply(event);
			this.onEvent?.(event);
		}
	}

	private apply(event: AnthropicStreamEvent): void {
		switch (event.type) {
			case "message_start":
				this.message = structuredClone(event.message);
				break;
			case "content_block_start":
				if (this.message) this.message.content[event.index] = structuredClone(event.content_block);
				break;
			case "content_block_delta": {
				const block = this.message?.content[event.index];
				if (!block) break;
				const delta = event.delta;
				if (delta.type === "text_delta" && block.type === "text") block.text += delta.text;
				else if (delta.type === "thinking_delta" && block.type === "thinking") block.thinking += delta.thinking;
				else if (delta.type === "signature_delta" && block.type === "thinking") {
					block.signature = (block.signature ?? "") + delta.signature;
				} else if (delta.type === "input_json_delta" && block.type === "tool_use") {
					this.argumentsByIndex.set(
						event.index,
						(this.argumentsByIndex.get(event.index) ?? "") + delta.partial_json,
					);
				}
				break;
			}
			case "content_block_stop": {
				const block = this.message?.content[event.index];
				if (block?.type === "tool_use" && this.argumentsByIndex.has(event.index)) {
					const raw = this.argumentsByIndex.get(event.index) ?? "";
					block.input = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
					this.argumentsByIndex.delete(event.index);
				}
				break;
			}
			case "message_delta":
				if (this.message) {
					Object.assign(this.message, event.delta);
					if (event.usage)
						this.message.usage = { ...this.message.usage, ...event.usage } as NativeMessage["usage"];
				}
				break;
			case "message_stop":
				this.complete = !!this.message?.stop_reason && this.argumentsByIndex.size === 0;
				break;
			case "error": {
				// Keep the type: it tells transient failures (api_error, overloaded_error) apart.
				const { type, message } = event.error ?? {};
				this.error = [type, message].filter(Boolean).join(": ") || "unknown stream error";
				break;
			}
		}
	}
}

interface Destroyable {
	destroy(error?: Error): void;
}

const STRIPPED_REQUEST_HEADERS = new Set([
	"host",
	"connection",
	"content-length",
	"transfer-encoding",
	"proxy-authorization",
	"proxy-connection",
	"accept-encoding",
]);

const STRIPPED_RESPONSE_HEADERS = new Set(["connection", "transfer-encoding", "server", "date"]);

/** Only Anthropic, or a loopback HTTP fixture for tests. */
export function validUpstream(value: string): URL {
	const url = new URL(value);
	const loopback = ["127.0.0.1", "localhost"].includes(url.hostname);
	const anthropic = url.protocol === "https:" && url.origin === ANTHROPIC_UPSTREAM;
	if (
		!(anthropic || (url.protocol === "http:" && loopback)) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	) {
		throw new Error("Claude Code upstream must be the Anthropic API or a loopback HTTP fixture.");
	}
	return url;
}

/** One listener per CLI. No active turn means no upstream access. */
export class RelayServer {
	private readonly prefix = `/turn/${randomBytes(32).toString("base64url")}`;
	private turn?: TurnRelay;
	private readonly server = http.createServer((request, response) => {
		const url = URL.parse(request.url ?? "/", "http://127.0.0.1");
		if (request.method !== "POST" || url?.pathname !== `${this.prefix}/v1/messages` || request.headers.origin) {
			response.writeHead(404).end();
			return;
		}
		if (!this.turn) {
			response.writeHead(400).end();
			return;
		}
		this.turn.accept(request, response, url);
	});

	async start(): Promise<string> {
		await new Promise<void>((resolve, reject) => {
			this.server.once("error", reject);
			this.server.listen(0, "127.0.0.1", () => {
				this.server.off("error", reject);
				resolve();
			});
		});
		const address = this.server.address() as AddressInfo;
		return `http://127.0.0.1:${address.port}${this.prefix}`;
	}

	begin(turn: TurnRelay): void {
		if (this.turn) throw new Error("Claude Code relay already in use.");
		this.turn = turn;
	}

	end(): void {
		this.turn?.abort();
		this.turn = undefined;
		this.server.closeAllConnections();
	}

	async close(): Promise<void> {
		this.end();
		await new Promise<void>((resolve) => {
			if (!this.server.listening) return resolve();
			this.server.close(() => resolve());
		});
	}
}

export class TurnRelay {
	readonly capture: AnthropicCapture;
	used = false;
	forwarded = false;
	denied = 0;
	status?: number;
	failure?: string;
	/** The request no longer matched Roam's history and was not forwarded. */
	mismatch = false;
	initialSystemMessages?: readonly unknown[];
	errorBody = Buffer.alloc(0);

	private readonly upstream: URL;
	private readonly sockets = new Set<Destroyable>();
	private readonly active = new Set<Promise<void>>();
	private cancelled = false;
	private readonly transformRequest: (body: Buffer) => RewrittenRequest;
	private readonly betas: readonly string[];
	private readonly timeoutMs: number;

	constructor(
		upstream: string,
		transformRequest: (body: Buffer) => RewrittenRequest,
		onEvent: (event: AnthropicStreamEvent) => void,
		options: { betas?: readonly string[]; timeoutMs?: number } = {},
	) {
		this.upstream = validUpstream(upstream);
		this.transformRequest = transformRequest;
		this.betas = options.betas ?? [];
		this.timeoutMs = options.timeoutMs ?? 300_000;
		this.capture = new AnthropicCapture(onEvent);
	}

	accept(request: http.IncomingMessage, response: http.ServerResponse, url: URL): void {
		const operation = this.handle(request, response, url).finally(() => this.active.delete(operation));
		this.active.add(operation);
	}

	/** Anthropic's error message, without echoing arbitrary response bodies. */
	errorText(): string {
		if (this.capture.error) return this.capture.error;
		try {
			const payload = JSON.parse(this.errorBody.toString("utf8")) as { error?: { message?: unknown } };
			return typeof payload.error?.message === "string" ? payload.error.message : "";
		} catch {
			return "";
		}
	}

	abort(): void {
		if (this.cancelled) return;
		this.cancelled = true;
		for (const socket of this.sockets) socket.destroy(new Error("Claude Code request aborted"));
		this.sockets.clear();
	}

	async settled(): Promise<void> {
		await Promise.allSettled([...this.active]);
	}

	private rewrite(body: Buffer): Buffer | undefined {
		try {
			const rewritten = this.transformRequest(body);
			this.initialSystemMessages = rewritten.initialSystemMessages;
			return rewritten.body;
		} catch {
			this.mismatch = true;
			return undefined;
		}
	}

	private async handle(request: http.IncomingMessage, response: http.ServerResponse, requestUrl: URL): Promise<void> {
		// Claude Code may try another generation after an inert tool call. Roam
		// owns the agent loop, so only the first request of a turn is forwarded.
		if (this.cancelled || this.used) {
			this.denied += 1;
			const body = Buffer.from(
				JSON.stringify({
					type: "error",
					error: { type: "invalid_request_error", message: "ROAM_CLAUDE_CODE_TURN_RELAY_CONSUMED" },
				}),
			);
			response.writeHead(400, { "content-type": "application/json", "content-length": body.length }).end(body);
			return;
		}
		this.used = true;
		this.sockets.add(request);
		this.sockets.add(response);

		let upstreamRequest: http.ClientRequest | undefined;
		try {
			const body = this.rewrite(await readBody(request));
			if (!body) {
				response.writeHead(400).end();
				return;
			}
			if (this.cancelled) return;

			const headers: http.OutgoingHttpHeaders = Object.fromEntries(
				Object.entries(request.headers).filter(
					([name, value]) => !STRIPPED_REQUEST_HEADERS.has(name.toLowerCase()) && value !== undefined,
				),
			);
			const pathPrefix = this.upstream.pathname.replace(/\/$/u, "");
			const transport = this.upstream.protocol === "https:" ? https : http;
			this.forwarded = true;
			const outgoing = transport.request({
				protocol: this.upstream.protocol,
				hostname: this.upstream.hostname,
				port: this.upstream.port || undefined,
				method: "POST",
				path: `${pathPrefix}/v1/messages${requestUrl.search}`,
				headers: {
					...headers,
					...withBetas(headers["anthropic-beta"], this.betas),
					"accept-encoding": "identity",
					"content-length": body.length,
				},
				timeout: this.timeoutMs,
			});
			upstreamRequest = outgoing;
			this.sockets.add(outgoing);

			const upstreamResponse = await new Promise<http.IncomingMessage>((resolve, reject) => {
				outgoing.once("response", resolve);
				outgoing.once("error", reject);
				outgoing.once("timeout", () => outgoing.destroy(new Error("Claude Code upstream timed out")));
				outgoing.end(body);
			});
			this.sockets.add(upstreamResponse);
			this.status = upstreamResponse.statusCode;

			const responseHeaders: http.OutgoingHttpHeaders = Object.fromEntries(
				Object.entries(upstreamResponse.headers).filter(
					([name, value]) => !STRIPPED_RESPONSE_HEADERS.has(name.toLowerCase()) && value !== undefined,
				),
			);
			response.writeHead(upstreamResponse.statusCode ?? 502, { ...responseHeaders, connection: "close" });

			for await (const rawChunk of upstreamResponse) {
				const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
				if (this.status === 200) this.capture.feed(chunk);
				else if (this.errorBody.length < 65_536) {
					this.errorBody = Buffer.concat([this.errorBody, chunk]).subarray(0, 65_536);
				}
				if (response.destroyed) throw new Error("Claude Code disconnected from the turn relay");
				if (!response.write(chunk)) await waitForDrain(response);
			}
			if (this.status === 200) this.capture.finish();
			response.end();
		} catch (error) {
			// Keep the reason short: it can reach the conversation as an error message.
			this.failure = error instanceof Error ? `${error.name}${errorCode(error)}` : "UnknownError";
			if (!response.headersSent) response.writeHead(this.cancelled ? 499 : 502).end();
			else response.destroy();
		} finally {
			if (upstreamRequest) this.sockets.delete(upstreamRequest);
			this.sockets.delete(request);
			this.sockets.delete(response);
			upstreamRequest?.destroy();
		}
	}
}

/** Add the request's betas to Claude Code's own, without duplicates. */
function withBetas(existing: http.OutgoingHttpHeader | undefined, betas: readonly string[]): http.OutgoingHttpHeaders {
	if (betas.length === 0) return {};
	const current = (Array.isArray(existing) ? existing.join(",") : String(existing ?? ""))
		.split(",")
		.map((value) => value.trim())
		.filter(Boolean);
	return { "anthropic-beta": [...new Set([...current, ...betas])].join(",") };
}

function errorCode(error: Error): string {
	const code = (error as { code?: unknown }).code;
	return typeof code === "string" ? ` (${code})` : "";
}

async function readBody(request: http.IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const rawChunk of request) chunks.push(Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk));
	return Buffer.concat(chunks);
}

async function waitForDrain(response: http.ServerResponse): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		// A response that already closed emits nothing more.
		if (response.destroyed || response.writableEnded) {
			reject(new Error("Claude Code disconnected from the turn relay"));
			return;
		}
		const cleanup = () => {
			response.off("drain", onDrain);
			response.off("close", onClose);
			response.off("error", onError);
		};
		const onDrain = () => {
			cleanup();
			resolve();
		};
		const onClose = () => {
			cleanup();
			reject(new Error("Claude Code disconnected from the turn relay"));
		};
		const onError = (error: Error) => {
			cleanup();
			reject(error);
		};
		response.once("drain", onDrain);
		response.once("close", onClose);
		response.once("error", onError);
	});
}
