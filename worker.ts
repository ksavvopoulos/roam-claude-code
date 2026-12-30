import { pluginFile } from "@earendil-works/chord/plugins";
import { BACKGROUND_CONTEXT, contribute, defineFacet, reportWarning } from "@earendil-works/pi-roam/v1";
import { admitBySessionAccess, createProvider } from "@earendil-works/pi-roam/v1/worker";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { ClaudeCode } from "./contract.ts";
import { API, NAME, PROVIDER } from "./models.ts";
import { accumulate, ClaudePerformance, emptyStats, type PerformanceStats, statsSchema } from "./performance.ts";
import { claudePlugin } from "./plugin.ts";
import { claudeStream } from "./transport/stream.ts";

const Published = claudePlugin.registry<PerformanceStats, PerformanceStats>("published", { version: 2 });

// One checkpoint per session worker, not a series of per-turn observations.
const Totals = claudePlugin.document("performance-totals", {
	version: 1,
	schema: statsSchema,
	persist: true,
	initial: emptyStats,
	checkpointWhen: () => true,
});

export default defineFacet((host, facet) => {
	thingHarness(facet, ClaudeCode);
	host.serve(Published, { compose: (table) => table[0]?.value ?? emptyStats() });
	host.serve(
		ClaudePerformance,
		(_params, _principal, _admitted, self) => {
			const stats = self.registry(Published);
			return { stats: () => self.derive([stats], ([snapshot]) => snapshot) };
		},
		{ admit: admitBySessionAccess(ClaudePerformance) },
	);
	contribute(host, claudePlugin.id("requests"), (self) => {
		const lifetime = new AbortController();
		self.open(
			async () => lifetime,
			(controller) => controller.abort(),
		);
		const stats = self.document(Totals);
		self.contribute(Published, stats);
		const stream = claudeStream(pluginFile("transport/inert-mcp.mjs"), lifetime.signal, (sample) => {
			if (lifetime.signal.aborted) return;
			// Merge inside the commit: concurrent agents may finish together. Never
			// block generation or retry a model call for a failed diagnostic write.
			void stats
				.change((draft) => {
					Object.assign(draft, accumulate(draft, sample));
				}, BACKGROUND_CONTEXT)
				.catch(() => {
					if (!lifetime.signal.aborted) {
						reportWarning("Claude performance counters could not be saved.", BACKGROUND_CONTEXT);
					}
				});
		});
		self.contribute(ModelProviderCode, [
			{
				kind: ClaudeCode.name,
				load: async () => {
					return createProvider({
						id: PROVIDER,
						name: NAME,
						// Roam supplies the current server definition with every request.
						models: [],
						auth: {},
						api: { [API]: { stream, streamSimple: stream } },
					});
				},
			},
		]);
	});
});
