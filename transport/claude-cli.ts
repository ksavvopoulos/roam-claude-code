// One short-lived Claude CLI per generation. No proxy, token handling, or
// CLI session resumption: Roam's transcript is the only durable history.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isModelRoute } from "../models.ts";
import { checkLogin } from "./login.ts";
import type { AnthropicStreamEvent, NativeFrame, NativeMessage, NativeOutputEvent } from "./native-types.ts";
import type { ToolManifestEntry } from "./transcript.ts";

interface Request {
	model: string;
	systemPrompt: string;
	frames: readonly NativeFrame[];
	manifest: readonly ToolManifestEntry[];
	inventory: string;
	signal: AbortSignal;
	effort?: string;
	maxTokens?: number;
	onEvent: (event: AnthropicStreamEvent) => void;
}

// Claude Code puts its working directory in an environment message right after
// the first user message. A per-request temporary directory would change that
// prefix every time and defeat prompt caching for the whole conversation, so
// the CLI always runs in the same private, empty directory.
const WORKDIR = join(homedir(), ".cache", "roam-claude-code", "cwd");

const billingError = () =>
	new Error("Claude Code billing: usage credits reported or required. Check Claude usage before continuing.");

// Translate a few actionable errors without echoing arbitrary CLI output.
function failure(text: string): Error {
	if (/extra usage|usage credits|overage/i.test(text)) return billingError();
	if (/prompt is too long|context.length|context window exceeded/i.test(text))
		return new Error("context_length_exceeded");
	if (/limit|quota/i.test(text)) return new Error("Claude Code billing: plan limit reached.");
	return new Error("Claude Code did not complete the request. Check the CLI login and model availability.");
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
async function readTurn(input: Request, lines: AsyncIterator<string>, send: (frame: NativeFrame) => void) {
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

	// Claude CLI may emit one assistant envelope per content block. Keep those
	// in wire order and compare them with the streamed blocks in EventTranslator.
	const parts: NativeMessage[] = [];
	// Per-turn stream state: the CLI sends the stop reason separately from the result.
	let stopped = false;
	let reason: string | null | undefined;
	for (;;) {
		const event = await next();
		if (event.type === "stream_event") {
			if (stopped) throw new Error("Claude Code attempted a second generation.");
			if (event.event.type === "error") throw failure(event.event.error?.message ?? "");
			if (event.event.type === "message_delta") reason = event.event.delta.stop_reason ?? reason;
			if (event.event.type === "message_stop") stopped = true;
			input.onEvent(event.event);
		} else if (event.type === "assistant") {
			if (event.error || event.message.error) throw failure(JSON.stringify(event.message.content));
			parts.push(event.message);
		} else if (event.type === "result") {
			const last = parts.at(-1);
			const content = parts.flatMap((part) => part.content);
			const tools = content.some((block) => block.type === "tool_use");
			const boundary = tools && event.subtype === "error_max_turns";
			if (!boundary && (event.is_error || event.subtype !== "success")) throw failure(String(event.result ?? ""));
			const usage = event.usage ?? last?.usage;
			if (
				!stopped ||
				!last ||
				!usage ||
				!Number.isFinite(usage.input_tokens) ||
				!Number.isFinite(usage.output_tokens) ||
				!content.length
			) {
				throw new Error("Incomplete Claude Code response.");
			}
			const stop_reason = reason ?? last.stop_reason ?? (tools ? "tool_use" : "end_turn");
			if (tools !== (stop_reason === "tool_use")) throw new Error("Inconsistent Claude Code tool response.");
			return { message: { ...last, content, stop_reason }, usage };
		}
	}
}

export async function runClaudeRequest(input: Request) {
	if (!isModelRoute(input.model)) throw new Error("Unknown Claude Code model.");
	const { bin, env } = await checkLogin(input.signal);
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
				env: { ...env, CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(input.maxTokens ?? 32_000) },
			},
		);
		const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
		const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
		// Close the private process group including the inert MCP inventory on
		// Stop, plugin unload, timeout, malformed output, or a successful turn.
		const stop = () => {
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
			return await readTurn(input, lines[Symbol.asyncIterator](), (frame) => {
				child.stdin.write(`${JSON.stringify({ ...frame, uuid: randomUUID() })}\n`);
			});
		} finally {
			input.signal.removeEventListener("abort", stop);
			stop();
			await closed;
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
