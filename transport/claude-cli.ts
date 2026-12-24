// One short-lived Claude CLI per generation. No token handling or CLI session
// resumption: Roam's transcript is the only durable history. The CLI talks to
// Anthropic through a private loopback relay that forwards one request,
// rewrites it for a stable prompt-cache prefix, and captures the response.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isModelRoute } from "../models.ts";
import { checkLogin } from "./login.ts";
import type { AnthropicStreamEvent, NativeFrame, NativeOutputEvent, NativeResult } from "./native-types.ts";
import { ANTHROPIC_UPSTREAM, TurnRelay } from "./relay.ts";
import { deriveInitialSystemMessages, rewriteRequest } from "./rewrite.ts";
import { NATIVE_TOOL_CHANGES_BETA, type NativeTranscriptPlan, type ToolManifestEntry } from "./transcript.ts";

interface Request {
	model: string;
	systemPrompt: string;
	frames: readonly NativeFrame[];
	manifest: readonly ToolManifestEntry[];
	inventory: string;
	signal: AbortSignal;
	/** Claude Code's environment messages from this conversation's first request, if known. */
	initialSystemMessages?: readonly unknown[];
	/** Native mid-conversation system and tool changes, for models that accept them. */
	native?: NativeTranscriptPlan;
	effort?: string;
	maxTokens?: number;
	onEvent: (event: AnthropicStreamEvent) => void;
}

// Claude Code puts its working directory in an environment message right after
// the first user message. A per-request temporary directory would change that
// prefix every time and defeat prompt caching for the whole conversation, so
// the CLI always runs in the same private, empty directory.
const WORKDIR = join(homedir(), ".cache", "roam-claude-code", "cwd");

// Only Node's test runner may point the relay at a loopback fixture, so a
// stray setting on a server cannot send credentials to a local port.
const upstream = () =>
	(process.env.NODE_TEST_CONTEXT ? process.env.ROAM_CLAUDE_UPSTREAM : undefined) ?? ANTHROPIC_UPSTREAM;

/** Anthropic refused the native tool-change form; nothing was generated or charged. */
export class NativeToolChangesRejected extends Error {}

const NATIVE_REJECTION = /tool_addition|tool_removal|tool_reference|defer_loading|mid-conversation|anthropic-beta|beta/i;

const billingError = () =>
	new Error("Claude Code billing: usage credits reported or required. Check Claude usage before continuing.");

// Translate a few actionable errors without echoing arbitrary CLI or API output.
function failure(text: string): Error {
	if (/extra usage|usage credits|overage/i.test(text)) return billingError();
	if (/prompt is too long|context.length|context window exceeded/i.test(text))
		return new Error("context_length_exceeded");
	if (/limit|quota/i.test(text)) return new Error("Claude Code billing: plan limit reached.");
	return new Error("Claude Code did not complete the request. Check the CLI login and model availability.");
}

// Worded so Roam's retry classifier recognizes transient failures.
function relayFailure(relay: TurnRelay): Error {
	// Not transient: the same history would produce the same request again.
	if (relay.mismatch) return new Error("Claude Code request did not match Roam's history; nothing was sent.");
	const text = relay.errorText();
	if (relay.status === 200 && !relay.capture.complete && !text) {
		return new Error("Claude Code upstream stream ended before message_stop.");
	}
	if (relay.status === undefined && relay.failure) {
		return new Error(`Claude Code upstream connection lost before a response: ${relay.failure}.`);
	}
	if ((relay.status ?? 0) >= 500 || /overloaded|api_error/i.test(text)) {
		return new Error(`Claude Code upstream server error (status ${relay.status ?? "unknown"}).`);
	}
	return failure(text);
}

function decode(line: string): NativeOutputEvent {
	try {
		const event = JSON.parse(line);
		if (typeof event?.type === "string") return event;
	} catch {
		/* Don't include the offending payload in error messages. */
	}
	throw new Error("Invalid Claude Code stream frame.");
}

// Only the final user frame should issue a request. Wait for a zero-turn
// acknowledgement before sending each subsequent chunk of replayed history.
// The relay delivers the response itself; stdout only reports the outcome.
async function readTurn(
	input: Request,
	lines: AsyncIterator<string>,
	send: (frame: NativeFrame) => void,
): Promise<NativeResult> {
	const next = async () => {
		const line = await lines.next();
		input.signal.throwIfAborted();
		if (line.done) throw new Error("Claude Code closed before returning a result.");
		const event = decode(line.value);
		if (event.type === "rate_limit_event" && event.rate_limit_info?.isUsingOverage === true) throw billingError();
		return event;
	};
	for (const frame of input.frames) {
		send(frame);
		if (frame.shouldQuery !== false) continue;
		for (;;) {
			const event = await next();
			if (event.type === "result" && event.num_turns === 0 && !event.is_error) break;
			if (event.type === "result" || event.type === "stream_event" || event.type === "assistant") {
				throw new Error("Claude Code rejected zero-turn history replay.");
			}
		}
	}
	for (;;) {
		const event = await next();
		if (event.type === "result") return event as NativeResult;
	}
}

export async function runClaudeRequest(input: Request) {
	if (!isModelRoute(input.model)) throw new Error("Unknown Claude Code model.");
	const { bin, env } = await checkLogin(input.signal);
	const relay = new TurnRelay(
		upstream(),
		(body) => rewriteRequest(body, input.frames, input.initialSystemMessages, input.native),
		input.onEvent,
		{ betas: input.native ? [NATIVE_TOOL_CHANGES_BETA] : [] },
	);
	const dir = await mkdtemp(join(tmpdir(), "roam-claude-"));
	try {
		await mkdir(WORKDIR, { recursive: true, mode: 0o700 });
		const manifest = join(dir, "tools.json");
		const prompt = join(dir, "system.md");
		await writeFile(manifest, JSON.stringify(input.manifest), { mode: 0o600 });
		await writeFile(prompt, input.systemPrompt, { mode: 0o600 });
		const mcpServers = input.manifest.length
			? { pi: { command: process.execPath, args: [input.inventory, manifest] } }
			: {};
		const baseUrl = await relay.start();
		input.signal.throwIfAborted();
		const child = spawn(
			bin,
			[
				"-p",
				"--model",
				input.model,
				"--verbose",
				"--input-format",
				"stream-json",
				"--output-format",
				"stream-json",
				"--include-partial-messages",
				"--max-turns",
				"1",
				"--no-session-persistence",
				"--disable-slash-commands",
				"--tools",
				"",
				"--setting-sources",
				"",
				"--permission-mode",
				"dontAsk",
				"--strict-mcp-config",
				"--mcp-config",
				JSON.stringify({ mcpServers }),
				"--system-prompt-file",
				prompt,
				...(input.effort ? ["--effort", input.effort] : []),
			],
			{
				cwd: WORKDIR,
				stdio: ["pipe", "pipe", "ignore"],
				detached: true,
				env: {
					...env,
					ANTHROPIC_BASE_URL: baseUrl,
					CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(input.maxTokens ?? 32_000),
				},
			},
		);
		const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
		const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
		// Close the private process group including the inert MCP inventory on
		// Stop, plugin unload, timeout, malformed output, or a successful turn.
		const stop = () => {
			relay.abort();
			lines.close();
			child.stdin.destroy();
			if (child.pid !== undefined) {
				try {
					process.kill(-child.pid, "SIGKILL");
				} catch {
					/* Already gone. */
				}
			}
		};
		lines.on("error", stop);
		child.once("error", () => lines.close());
		child.stdin.on("error", stop);
		input.signal.addEventListener("abort", stop, { once: true });
		try {
			const result = await readTurn(input, lines[Symbol.asyncIterator](), (frame) => {
				child.stdin.write(`${JSON.stringify({ ...frame, uuid: randomUUID() })}\n`);
			});
			await relay.settled();
			input.signal.throwIfAborted();
			if (!relay.used) throw new Error("Claude Code finished without a model request.");
			const message = relay.capture.message;
			if (input.native && relay.status === 400 && NATIVE_REJECTION.test(relay.errorText())) {
				throw new NativeToolChangesRejected("Claude Code model does not accept native tool changes.");
			}
			if (relay.status !== 200 || !relay.capture.complete || !message) throw relayFailure(relay);

			const tools = message.content.some((block) => block.type === "tool_use");
			// After an inert tool call Claude Code ends at max turns, or its next
			// generation was refused by the relay. Both leave the captured turn intact.
			const boundary = (tools && result.subtype === "error_max_turns") || relay.denied > 0;
			if (!boundary && (result.is_error || result.subtype !== "success")) throw failure(String(result.result ?? ""));
			const usage = message.usage ?? result.usage;
			if (!usage || !Number.isFinite(usage.input_tokens) || !Number.isFinite(usage.output_tokens)) {
				throw new Error("Incomplete Claude Code response.");
			}
			if (!message.content.length) throw new Error("Incomplete Claude Code response.");
			const stop_reason = message.stop_reason ?? (tools ? "tool_use" : "end_turn");
			if (tools !== (stop_reason === "tool_use")) throw new Error("Inconsistent Claude Code tool response.");
			return {
				message: { ...message, stop_reason },
				usage,
				initialSystemMessages: input.initialSystemMessages ?? deriveInitialSystemMessages(relay.originalRequestBody),
			};
		} finally {
			input.signal.removeEventListener("abort", stop);
			stop();
			await closed;
		}
	} finally {
		await relay.close();
		await rm(dir, { recursive: true, force: true });
	}
}
