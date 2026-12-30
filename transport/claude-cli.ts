// Roam owns the transcript. A compatible CLI can consume just the newest
// frame; every generation still has a separate, single-use forwarding gate.
import { randomUUID } from "node:crypto";
import { isModelRoute } from "../models.ts";
import type { Sample } from "../performance.ts";
import { type ClaudeProcess, continuation, type Launch, launchClaude, WarmProcesses } from "./claude-process.ts";
import { checkLogin } from "./login.ts";
import type { AnthropicStreamEvent, NativeFrame, NativeOutputEvent, NativeResult } from "./native-types.ts";
import { ANTHROPIC_UPSTREAM, TurnRelay } from "./relay.ts";
import { rewriteRequest } from "./rewrite.ts";
import { INLINE_TOOLS_BETA, NATIVE_TOOL_CHANGES_BETA, type NativeTranscriptPlan, type ToolManifestEntry } from "./transcript.ts";

interface Request {
	sample: Sample;
	sessionId?: string;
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

// Only Node's test runner may point the relay at a loopback fixture, so a
// stray setting on a server cannot send credentials to a local port.
const upstream = () =>
	(process.env.NODE_TEST_CONTEXT ? process.env.ROAM_CLAUDE_UPSTREAM : undefined) ?? ANTHROPIC_UPSTREAM;

/** Anthropic refused the native tool-change form; nothing was generated or charged. */
export class NativeToolChangesRejected extends Error {}

const NATIVE_REJECTION =
	/tool_addition|tool_removal|tool_reference|tool_definition|inline-tools|defer_loading|mid-conversation|anthropic-beta/i;
const BILLING_REJECTION = /extra usage|usage credits|overage/i;

class BillingError extends Error {}

const billingError = () =>
	new BillingError("Claude Code billing: usage credits reported or required. Check Claude usage before continuing.");

// Translate a few actionable errors without echoing arbitrary CLI or API output.
function failure(text: string): Error {
	if (BILLING_REJECTION.test(text)) return billingError();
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
async function readTurn(input: Request, cli: ClaudeProcess, marker?: string): Promise<NativeResult> {
	const next = async () => {
		const line = await cli.lines.next();
		input.signal.throwIfAborted();
		if (line.done) throw new Error("Claude Code closed before returning a result.");
		const event = decode(line.value);
		if (event.type === "rate_limit_event" && event.rate_limit_info?.isUsingOverage === true) throw billingError();
		return event;
	};
	const queryId = randomUUID();
	const frames = marker ? input.frames.slice(-1) : input.frames;
	for (const frame of frames) {
		const message = frame.message;
		const nextFrame = marker
			? { ...frame, message: { ...message, content: [...message.content, { type: "text", text: marker }] } }
			: frame;
		cli.send(nextFrame, frame === frames.at(-1) ? queryId : randomUUID());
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
		if (event.type !== "result") continue;
		const ids = event.user_message_uuids;
		if (Array.isArray(ids) && ids.length && !ids.includes(queryId)) continue;
		return event;
	}
}

function response(input: Request, relay: TurnRelay, result: NativeResult) {
	if (!relay.used) throw new Error("Claude Code finished without a model request.");
	const message = relay.capture.message;
	if (input.native && relay.status === 400) {
		const reason = relay.errorText();
		if (BILLING_REJECTION.test(reason)) throw billingError();
		if (NATIVE_REJECTION.test(reason)) {
			throw new NativeToolChangesRejected("Claude Code model does not accept native tool changes.");
		}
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
		initialSystemMessages: relay.initialSystemMessages,
	};
}

interface Turn {
	cli: ClaudeProcess;
	output: ReturnType<typeof response>;
	reusable: boolean;
}

async function attempt(input: Request, launch: Launch, warm?: ClaudeProcess): Promise<Turn> {
	const started = performance.now();
	const { sample } = input;
	const marker = warm ? randomUUID() : undefined;
	const beta = input.native?.inline ? INLINE_TOOLS_BETA : NATIVE_TOOL_CHANGES_BETA;
	const relay = new TurnRelay(
		launch.upstream,
		(body) => {
			const arrived = performance.now();
			sample[warm ? "warmMs" : "coldMs"] += arrived - started;
			sample[warm ? "warmCount" : "coldCount"]++;
			try {
				return rewriteRequest(body, input.frames, input.initialSystemMessages, input.native, marker);
			} finally {
				sample.rewriteMs += performance.now() - arrived;
				sample.rewriteCount++;
			}
		},
		input.onEvent,
		{ betas: input.native ? [beta] : [] },
	);
	const cli = warm ?? (await launchClaude(launch, input.signal));
	if (!warm) sample.launches++;
	input.signal.addEventListener("abort", cli.stop, { once: true });
	try {
		input.signal.throwIfAborted();
		cli.listener.begin(relay);
		const result = await readTurn(input, cli, marker);
		await relay.settled();
		input.signal.throwIfAborted();
		const output = response(input, relay, result);
		// The CLI and MCP inventory have read their launch files. Never leave
		// prompts on disk while idle, including on abrupt worker shutdown.
		if (!warm) await cli.clearFiles();
		input.signal.throwIfAborted();
		const complete = output.message.stop_reason === "end_turn" || output.message.stop_reason === "tool_use";
		return { cli, output, reusable: complete && !relay.denied && !relay.failure };
	} catch (error) {
		// A stale process can die or disagree with Roam's history. Only
		// retry before *any* upstream request. Never retry a billing error.
		const stale = relay.mismatch || cli.stopped.aborted;
		await Promise.all([cli.close(), relay.settled(), warm ? undefined : cli.clearFiles()]);
		input.signal.throwIfAborted();
		if (warm && stale && !relay.forwarded && !(error instanceof BillingError)) return attempt(input, launch);
		throw error;
	} finally {
		input.signal.removeEventListener("abort", cli.stop);
		cli.listener.end();
	}
}

export function createClaudeRunner(lifetime: AbortSignal) {
	const pool = new WarmProcesses(lifetime);
	const busy = new Set<string>();
	return async (input: Request) => {
		if (!isModelRoute(input.model)) throw new Error("Unknown Claude Code model.");
		// Concurrent requests for the same session are one-shot and cannot
		// replace the primary conversation's continuation.
		const session = input.sessionId && !busy.has(input.sessionId) ? input.sessionId : undefined;
		if (session) busy.add(session);
		try {
			const { sample } = input;
			const authStart = performance.now();
			const login = await checkLogin(input.signal).finally(() => {
				sample.authMs += performance.now() - authStart;
				sample.authCount++;
			});
			input.signal.throwIfAborted();
			const { model, systemPrompt, manifest, inventory, effort, maxTokens } = input;
			const launch = { login, upstream: upstream(), model, systemPrompt, manifest, inventory, effort, maxTokens };
			const key = session ? continuation(launch, input.frames) : undefined;
			if (!session) sample.bypass++;
			const warm = session && key ? pool.take(session, key, sample) : undefined;
			const { cli, output, reusable } = await attempt(input, launch, warm);
			if (session && key && reusable && !input.signal.aborted && !cli.stopped.aborted) {
				pool.park(session, cli, key, output.message);
			} else {
				await cli.close();
				input.signal.throwIfAborted();
			}
			const path = !warm ? "cold" : cli === warm ? "warm" : "fallback";
			return { ...output, path } as const;
		} catch (error) {
			if (session) pool.discard(session);
			throw error;
		} finally {
			if (session) busy.delete(session);
		}
	};
}
