import type { Model } from "@earendil-works/pi-roam/v1";
import type { ModelId, ProviderTypeId } from "@earendil-works/pi-roam/v1/providers";

export const PROVIDER = "roam-claude-code" as ProviderTypeId;
export const NAME = "Claude Code Subscription";
export const API = "claude-code-stream-json";

// Only CLI aliases. Never let the model picker supply arbitrary command-line options.
// Conservative limits: no CLI discovery traffic, no assumed extended-context entitlement.
export const MODELS = ["default", "sonnet", "opus", "haiku"].map(
	(alias) =>
		({
			id: alias as ModelId,
			name: `Claude Code · ${alias[0]!.toUpperCase()}${alias.slice(1)}`,
			api: API,
			provider: PROVIDER,
			baseUrl: "process://claude-code",
			reasoning: alias !== "haiku",
			input: ["text", "image"],
			contextWindow: 200_000,
			maxTokens: 32_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		}) satisfies Model<typeof API>,
);
