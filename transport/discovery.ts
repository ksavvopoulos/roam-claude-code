// Claude Code stream-json initialization, based on pi-claude-code (see LICENSE).
// Close stdin after the single control request. No user frame or inference.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { modelsFromDiscovery } from "../models.ts";
import type { checkLogin } from "./login.ts";

const exec = promisify(execFile);

export function parseCatalog(output: string, id: string) {
	for (const line of output.split("\n")) {
		if (!line.trim()) continue;
		const event = JSON.parse(line);
		if (event?.type !== "control_response" || event.response?.request_id !== id) continue;
		if (event.response.subtype === "success") return modelsFromDiscovery(event.response.response?.models);
		break;
	}
	return [];
}

export async function discoverModels({ bin, env }: Awaited<ReturnType<typeof checkLogin>>, signal?: AbortSignal) {
	signal?.throwIfAborted();
	const id = randomUUID();
	try {
		const run = exec(
			bin,
			[
				"-p",
				"--model",
				"default",
				"--verbose",
				"--input-format",
				"stream-json",
				"--output-format",
				"stream-json",
				"--no-session-persistence",
				"--disable-slash-commands",
				"--tools",
				"",
				"--setting-sources",
				"",
				"--permission-mode",
				"dontAsk",
				"--permission-prompts",
				"none",
				"--strict-mcp-config",
				"--mcp-config",
				'{"mcpServers":{}}',
			],
			{ env, signal, cwd: tmpdir(), timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 },
		);
		// Early CLI exits can close stdin before the write; exec reports failure below.
		run.child.stdin
			?.on("error", () => {})
			.end(`${JSON.stringify({ type: "control_request", request_id: id, request: { subtype: "initialize" } })}\n`);
		return parseCatalog((await run).stdout, id);
	} catch {
		// Never forward CLI diagnostics or account metadata to Roam.
		signal?.throwIfAborted();
		return [];
	}
}
