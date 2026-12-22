import { admin, obj } from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { claudePlugin } from "./plugin.ts";

export const ClaudeCode = claudePlugin.thing("subscription", {
	implements: ModelProvider,
	version: 1,
	make: { atLeast: admin, for: "people" },
	ticks: {},
	input: obj({}),
});
