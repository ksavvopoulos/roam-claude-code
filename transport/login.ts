// Use a clean environment for both status and generation. In particular do not
// forward Pi's API keys, auth tokens, endpoint overrides, or NODE_OPTIONS.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export function cliEnvironment(): NodeJS.ProcessEnv {
	const config = process.env.CLAUDE_CONFIG_DIR;
	return {
		HOME: homedir(),
		PATH: process.env.PATH,
		LANG: "C.UTF-8",
		...(config ? { CLAUDE_CONFIG_DIR: config } : {}),
		DISABLE_AUTOUPDATER: "1",
		DISABLE_TELEMETRY: "1",
		DISABLE_ERROR_REPORTING: "1",
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
		CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
		CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
		CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
		CLAUDE_CODE_MAX_RETRIES: "0",
		ENABLE_TOOL_SEARCH: "false",
		DISABLE_AUTO_COMPACT: "1",
		DISABLE_COMPACT: "1",
		CLAUDE_CODE_TOTAL_TOKENS_REMINDER: "off",
	};
}

export function isSubscription(status: unknown): boolean {
	if (status === null || typeof status !== "object") return false;
	const account = status as Record<string, unknown>;
	return (
		account.loggedIn === true &&
		account.authMethod === "claude.ai" &&
		(account.apiProvider === undefined || account.apiProvider === "firstParty") &&
		typeof account.subscriptionType === "string" &&
		/^(pro|max|team)$/i.test(account.subscriptionType)
	);
}

export async function checkLogin(signal?: AbortSignal) {
	const local = join(homedir(), ".local", "bin", "claude");
	const override = process.env.ROAM_CLAUDE_BIN;
	if (override !== undefined && !isAbsolute(override)) throw new Error("ROAM_CLAUDE_BIN must be an absolute path.");
	const bin = override ?? (existsSync(local) ? local : "claude");
	const env = cliEnvironment();
	try {
		const { stdout } = await exec(bin, ["auth", "status"], {
			env,
			signal,
			cwd: tmpdir(),
			timeout: 10_000,
			maxBuffer: 64 * 1024,
			killSignal: "SIGKILL",
		});
		if (isSubscription(JSON.parse(stdout))) {
			// Invalidate warm processes on account changes without retaining account details.
			return { bin, env, loginFingerprint: createHash("sha256").update(stdout).digest("hex") };
		}
	} catch {
		// Never forward CLI stderr, account identifiers or an exec error to the conversation.
		signal?.throwIfAborted();
	}
	throw new Error(
		"Claude Code billing: a local Claude Pro, Max or Team login is required. Run claude auth login on the Pi server.",
	);
}
