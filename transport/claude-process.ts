// Process lifetime is separate from turn lifetime. A cached CLI owns only its
// pipes and private listener, never a turn's capture or callbacks.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { registerSessionResourceCleanup } from "@earendil-works/pi-roam/v1/worker";
import type { Sample } from "../performance.ts";
import type { checkLogin } from "./login.ts";
import type { NativeFrame, NativeMessage } from "./native-types.ts";
import { RelayServer } from "./relay.ts";
import type { ToolManifestEntry } from "./transcript.ts";

export interface Launch {
	login: Awaited<ReturnType<typeof checkLogin>>;
	upstream: string;
	model: string;
	systemPrompt: string;
	manifest: readonly ToolManifestEntry[];
	inventory: string;
	effort?: string;
	maxTokens?: number;
}

// Claude Code puts its working directory in an environment message right after
// the first user message. A per-request temporary directory would change that
// prefix every time and defeat prompt caching for the whole conversation, so
// the CLI always runs in the same private, empty directory.
const WORKDIR = join(homedir(), ".cache", "roam-claude-code", "cwd");

export async function launchClaude(input: Launch, signal: AbortSignal) {
	const { bin, env } = input.login;
	const listener = new RelayServer();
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
		const baseUrl = await listener.start();
		signal.throwIfAborted();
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
		const iterator = lines[Symbol.asyncIterator]();
		const stopped = new AbortController();
		const clearFiles = () => rm(dir, { recursive: true, force: true });
		const stop = () => {
			if (stopped.signal.aborted) return;
			stopped.abort();
			listener.end();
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
		lines.once("close", stop);
		child.once("error", stop);
		child.once("exit", stop);
		child.stdin.on("error", stop);
		return {
			listener,
			lines: iterator,
			stopped: stopped.signal,
			clearFiles,
			stop,
			send(frame: NativeFrame, uuid: string) {
				child.stdin.write(`${JSON.stringify({ ...frame, uuid })}\n`);
			},
			async close() {
				stop();
				await Promise.all([closed, listener.close()]);
			},
		};
	} catch (error) {
		await listener.close();
		await rm(dir, { recursive: true, force: true });
		throw error;
	}
}

export type ClaudeProcess = Awaited<ReturnType<typeof launchClaude>>;

// Hash the canonical messages once (not shouldQuery, which changes on replay).
// Copy the hash state just before the latest user frame to compare the old tip;
// extend it with the new exchange when parking. Never retain the frames in idle.
export function continuation(launch: Launch, frames: readonly NativeFrame[]) {
	const fingerprint = createHash("sha256").update(JSON.stringify(launch)).digest("hex");
	const history = createHash("sha256");
	for (let index = 0; index < frames.length - 1; index++) {
		history.update(JSON.stringify(frames[index]!.message));
	}
	const prefix = history.copy().digest("hex");
	const latest = frames.at(-1)!.message;
	history.update(JSON.stringify(latest));
	// The CLI can drop a duplicate tool result, including images. Replay
	// media tool results cold so Claude Code applies its normal resizing.
	const media = latest.content.some((block) => {
		const item = block as { type: string; content?: unknown };
		return item.type === "tool_result" && Array.isArray(item.content);
	});
	return {
		fingerprint,
		prefix,
		media,
		tip(reply: NativeMessage) {
			const message = { role: "assistant", content: reply.content, model: reply.model ?? launch.model };
			return history.update(JSON.stringify(message)).digest("hex");
		},
	};
}

type Continuation = ReturnType<typeof continuation>;

const IDLE_MS = 5 * 60_000;
const MAX_IDLE = 2;

interface Idle {
	cli: ClaudeProcess;
	launch: string;
	tip: string;
	detach: () => void;
}

/** A checked-out process is never in the map, even while awaiting I/O. */
export class WarmProcesses {
	private readonly idle = new Map<string, Idle>();

	constructor(lifetime: AbortSignal) {
		lifetime.addEventListener("abort", () => {
			for (const session of this.idle.keys()) this.discard(session);
		}, { once: true });
	}

	private remove(session: string) {
		const entry = this.idle.get(session);
		this.idle.delete(session);
		entry?.detach();
		return entry;
	}

	discard(session: string) {
		void this.remove(session)?.cli.close().catch(() => {});
	}

	take(session: string, key: Continuation, sample: Sample) {
		const entry = this.remove(session);
		if (!entry) return;
		if (key.media) sample.mediaMiss++;
		else if (entry.launch !== key.fingerprint) sample.configMiss++;
		else if (entry.tip !== key.prefix) sample.historyMiss++;
		else return entry.cli;
		void entry.cli.close().catch(() => {});
	}

	park(session: string, cli: ClaudeProcess, key: Continuation, reply: NativeMessage) {
		const tip = key.tip(reply);
		const oldest = this.idle.keys().next().value;
		if (oldest && this.idle.size >= MAX_IDLE) this.discard(oldest);
		const expire = () => this.discard(session);
		const unregister = registerSessionResourceCleanup((id) => {
			if (id === undefined || id === session) expire();
		});
		const timer = setTimeout(expire, IDLE_MS).unref();
		cli.stopped.addEventListener("abort", expire, { once: true });
		this.idle.set(session, {
			cli,
			launch: key.fingerprint,
			tip,
			detach: () => {
				unregister();
				clearTimeout(timer);
				cli.stopped.removeEventListener("abort", expire);
			},
		});
	}
}
