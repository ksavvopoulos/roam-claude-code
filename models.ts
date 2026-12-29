import type { Model } from "@earendil-works/pi-roam/v1";
import type { ModelId, ProviderTypeId } from "@earendil-works/pi-roam/v1/providers";

export const PROVIDER = "roam-claude-code" as ProviderTypeId;
export const NAME = "Claude Code Subscription";
export const API = "claude-code-stream-json";

const aliases = ["default", "sonnet", "opus", "haiku"];
const versioned = /^claude-([a-z][a-z0-9]*)-(\d{1,3})(?:-(\d{1,3}))?(?:-(\d{8}))?(?:\[1m\])?$/;
const levels = ["low", "medium", "high", "xhigh", "max"];
const title = (name: string) => name[0]!.toUpperCase() + name.slice(1);

// The CLI catalog omits context sizes. Claude 5 and later accept 1M tokens, but
// every request rereads the conversation and an expired cache rewrites all of
// it, so compact at 400K to protect subscription limits. Others stay at 200K.
const DEFAULT_WINDOW = 200_000;
const LARGE_MODEL_WINDOW = 400_000;
const largeFamilies = ["opus", "sonnet", "haiku", "fable"];

// Roam checks membership in the server catalog before dispatch. Check syntax
// separately in the worker: CLI arguments must never come from display text.
export function isModelRoute(id: string) {
	return aliases.includes(id) || versioned.test(id);
}

function model(id: string, label: string, contextWindow: number, reasoning: boolean, row?: Record<string, unknown>) {
	const efforts = row?.supportedEffortLevels;
	const thinkingLevelMap =
		reasoning && Array.isArray(efforts) && efforts.some((level) => levels.includes(level))
			? {
					minimal: null,
					...(row?.supportsThinkingOff === false ? { off: null } : {}),
					...Object.fromEntries(levels.map((level) => [level, efforts.includes(level) ? level : null])),
				}
			: undefined;
	return {
		id: id as ModelId,
		name: `Claude Code · ${label}${contextWindow === 1_000_000 ? " · 1M" : ""}`,
		api: API,
		provider: PROVIDER,
		baseUrl: "process://claude-code",
		reasoning,
		...(thinkingLevelMap ? { thinkingLevelMap } : {}),
		input: ["text", "image"],
		contextWindow,
		maxTokens: 32_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	} satisfies Model<typeof API>;
}

export type ClaudeModel = ReturnType<typeof model>;
export const FALLBACK_MODELS = aliases.map((alias) => model(alias, title(alias), DEFAULT_WINDOW, alias !== "haiku"));

// Derive names from verified ids, not descriptions. A pin goes to the CLI as
// that exact id, never back through the moving alias that advertised it.
function choices(input: unknown): ClaudeModel[] {
	if (!input || typeof input !== "object") return [];
	const row = input as Record<string, unknown>;
	const value = row.value;
	if (typeof value !== "string" || !/^[a-z][a-z0-9-]{0,80}(?:\[1m\])?$/.test(value)) return [];
	const alias = value.replace(/\[1m\]$/, "");
	const resolved = versioned.test(value) ? value : row.resolvedModel;
	const match = typeof resolved === "string" ? versioned.exec(resolved) : null;
	const large =
		value.endsWith("[1m]") ||
		match?.[0].endsWith("[1m]") ||
		row.contextWindow === 1_000_000 ||
		(typeof row.description === "string" && /\b1M context\b/i.test(row.description));
	const standard =
		match && largeFamilies.includes(match[1]!) && Number(match[2]) >= 5 ? LARGE_MODEL_WINDOW : DEFAULT_WINDOW;
	const window = large ? 1_000_000 : standard;
	const reasoning = row.supportsEffort === true || row.supportsAdaptiveThinking === true;
	const label = match
		? `${title(match[1]!)} ${match[2]}${match[3] ? `.${match[3]}` : ""}${match[4] ? ` (${match[4]})` : ""}`
		: title(alias);
	const pin = match
		? [model(match[0].replace(/\[1m\]$/, "") + (large ? "[1m]" : ""), label, window, reasoning, row)]
		: [];
	// Roam requires a listed row for existing sessions to keep using their old ids.
	if (!aliases.includes(alias)) return pin;
	const name = alias === "default" ? (match ? `Default (${label})` : "Default") : `${label} (auto)`;
	return [model(alias, name, alias === "default" || value === alias ? window : standard, reasoning, row), ...pin];
}

export function modelsFromDiscovery(rows: unknown): ClaudeModel[] {
	if (!Array.isArray(rows)) return [];
	// Default and a family alias often resolve to the same exact version.
	return [...new Map(rows.flatMap(choices).map((entry) => [entry.id, entry])).values()];
}
