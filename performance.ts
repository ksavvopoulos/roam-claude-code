// A session worker publishes a fixed number of counters, not a trace. No
// request IDs, prompts, tool names, results or account data cross this boundary.
import { num, obj, Session, SessionId, type Static } from "@earendil-works/pi-roam/v1";
import { claudePlugin } from "./plugin.ts";

// A diagnostic threshold on a whole incoming batch, never an output limit.
export const LARGE_BATCH_CHARS = 32_000;

const value = num({ min: 0 });
const fields = {
	completed: value,
	failed: value,
	aborted: value,
	warm: value,
	cold: value,
	fallback: value,
	launches: value,
	historyMiss: value,
	configMiss: value,
	mediaMiss: value,
	bypass: value,
	input: value,
	cacheRead: value,
	cacheWrite: value,
	output: value,
	reasoning: value,
	reasoningOutput: value,
	lastInput: value,
	lastWindow: value,
	toolChars: value,
	toolResults: value,
	largestToolChars: value,
	largestBatchChars: value,
	toolBatches: value,
	warmToolBatches: value,
	largeBatches: value,
	largeBatchWrites: value,
	authMs: value,
	authCount: value,
	prepareMs: value,
	prepareCount: value,
	coldMs: value,
	coldCount: value,
	warmMs: value,
	warmCount: value,
	rewriteMs: value,
	rewriteCount: value,
	firstTokenMs: value,
	firstTokenCount: value,
	warmFirstMs: value,
	warmFirstCount: value,
	coldFirstMs: value,
	coldFirstCount: value,
};
export const statsSchema = obj(fields);
export type PerformanceStats = Static<typeof statsSchema>;

export const ClaudePerformance = claudePlugin.remote("performance", {
	version: 2,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: { stats: statsSchema },
	ticks: { configure: { gives: ["stats"] } },
});

const keys = Object.keys(fields) as (keyof PerformanceStats)[];
export type Sample = Record<keyof PerformanceStats, number>;

export function emptyStats(): Sample {
	return Object.fromEntries(keys.map((key) => [key, 0])) as Sample;
}

/** Merge at completion, so overlapping requests cannot lose each other's counts. */
export function accumulate(previous: PerformanceStats, sample: PerformanceStats): PerformanceStats {
	const totals = emptyStats();
	for (const key of keys) totals[key] = previous[key] + sample[key];
	const latest = sample.completed ? sample : previous;
	return {
		...totals,
		lastInput: latest.lastInput,
		lastWindow: latest.lastWindow,
		largestToolChars: Math.max(sample.largestToolChars, previous.largestToolChars),
		largestBatchChars: Math.max(sample.largestBatchChars, previous.largestBatchChars),
	};
}
