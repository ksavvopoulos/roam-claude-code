import { pluginFile } from "@earendil-works/chord/plugins";
import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { createProvider } from "@earendil-works/pi-roam/v1/worker";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { ClaudeCode } from "./contract.ts";
import { MODELS, NAME, PROVIDER } from "./models.ts";
import { claudePlugin } from "./plugin.ts";
import { claudeStream } from "./transport/stream.ts";

export default defineFacet((host, facet) => {
	thingHarness(facet, ClaudeCode);
	contribute(host, claudePlugin.id("requests"), (self) => {
		const lifetime = new AbortController();
		self.open(
			async () => lifetime,
			(controller) => controller.abort(),
		);
		self.contribute(ModelProviderCode, [
			{
				kind: ClaudeCode.name,
				load: async () => {
					const stream = claudeStream(pluginFile("transport/inert-mcp.mjs"), lifetime.signal);
					return createProvider({
						id: PROVIDER,
						name: NAME,
						models: MODELS,
						auth: {},
						api: { stream, streamSimple: stream },
					});
				},
			},
		]);
	});
});
