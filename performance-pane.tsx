import { formatNumber } from "@earendil-works/pi-roam/v1";
import { ErrorLine, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import type { SidePartProps } from "@earendil-works/pi-roam/v1/web/transcript";
import styles from "./performance.module.css";
import { ClaudePerformance, LARGE_BATCH_CHARS, type PerformanceStats } from "./performance.ts";
import { claudePlugin } from "./plugin.ts";

const READ = ["stats"] as const;
const PERCENT: Intl.NumberFormatOptions = { style: "percent", maximumFractionDigits: 1 };
const formats = {
	count: (value: number) => formatNumber(value),
	share: (ratio: number) => formatNumber(ratio, PERCENT),
	duration: (ms: number) =>
		ms >= 1000 ? `${formatNumber(Math.round(ms / 10) / 100)} s` : `${formatNumber(Math.round(ms * 10) / 10)} ms`,
};

export const performanceMessages = claudePlugin.messages(
	{
		en: {
			...formats,
			title: "Claude Performance",
			loading: "Loading performance data…",
			noAccess: "You need Editor access to this session to see performance data.",
			empty: "No Claude Code requests recorded yet.",
			scope: "All agents in this session. Totals are saved with the session, starting when persistent counters were enabled.",
			requests: "Requests",
			completed: "Completed",
			failed: "Failed",
			aborted: "Aborted",
			warm: "Warm",
			cold: "Cold",
			fallback: "Warm → cold",
			reuse: "Warm reuse / completed",
			timing: "Timing",
			average: "Mean",
			samples: "Samples",
			auth: "Authentication",
			prepare: "Preparation",
			coldWait: "Cold CLI",
			warmWait: "Warm CLI",
			rewrite: "Request rewrite",
			firstToken: "Time to first token",
			warmFirst: "First token · warm",
			coldFirst: "First token · cold",
			reasoning: "Thinking / output when reported",
			toolReuse: "Warm after tools",
			batch: "Largest batch (characters)",
			large: (n: number) => `Batches ≥ ${formatNumber(n)} characters`,
			batchWrites: "Cache writes on large batches / all writes",
			advice: "Those writes include other input too. For smaller batches, narrow searches and read only the lines you need.",
			timingNote:
				"CLI: from process acquisition to the HTTP request, excluding authentication and rewrite. Cold includes startup and replay. First token: from request start, including thinking. Warm and cold first-token times exclude failures and fallbacks.",
			tokens: "Tokens · completed requests",
			input: "Uncached input",
			cacheRead: "Cache reads",
			cacheWrite: "Cache writes",
			output: "Output",
			cacheShare: "Cache reads / total input",
			context: "Last input / context window",
			attempts: "CLI attempts",
			launches: "CLI launches",
			history: "History mismatch",
			config: "Settings mismatch",
			media: "Media prevented reuse",
			bypass: "Reuse bypassed",
			tools: "Tool results · text only",
			results: "Results",
			chars: "Characters",
			largest: "Largest result (characters)",
			toolsNote: "One batch groups all new tool results in a completed request. Replayed history is excluded.",
		},
		de: {
			...formats,
			title: "Claude-Leistung",
			loading: "Leistungsdaten werden geladen…",
			noAccess: "Für die Leistungsdaten brauchst du Bearbeitungsrechte in dieser Sitzung.",
			empty: "Noch keine Anfragen über Claude Code erfasst.",
			scope: "Alle Agenten dieser Sitzung. Die Summen werden seit Einführung der dauerhaften Zähler mit der Sitzung gespeichert.",
			requests: "Anfragen",
			completed: "Abgeschlossen",
			failed: "Fehlgeschlagen",
			aborted: "Abgebrochen",
			warm: "Warm",
			cold: "Kalt",
			fallback: "Warm → kalt",
			reuse: "Warm / abgeschlossen",
			timing: "Dauer",
			average: "Mittelwert",
			samples: "Messungen",
			auth: "Anmeldung",
			prepare: "Vorbereitung",
			coldWait: "CLI (kalt)",
			warmWait: "CLI (warm)",
			rewrite: "Anfrage umschreiben",
			firstToken: "Zeit bis zum ersten Token",
			warmFirst: "Erstes Token · warm",
			coldFirst: "Erstes Token · kalt",
			reasoning: "Denktokens / Ausgabe bei bekannter Aufteilung",
			toolReuse: "Warm nach Werkzeugaufrufen",
			batch: "Größte Gruppe (Zeichen)",
			large: (n: number) => `Gruppen ab ${formatNumber(n)} Zeichen`,
			batchWrites: "Cache-Schreibzugriffe bei großen Gruppen / insgesamt (Token)",
			advice: "Dazu zählen auch andere Eingaben. Für kleinere Gruppen die Suche eingrenzen und nur benötigte Zeilen lesen.",
			timingNote:
				"CLI: von der Prozessanforderung bis zur HTTP-Anfrage, ohne Anmeldung und Umschreiben. Kalt umfasst Start und Wiedergabe des Verlaufs. Erstes Token: ab Anfragebeginn, auch bei Denktokens. Warm und kalt ohne Fehler und Wiederholungen.",
			tokens: "Token · abgeschlossene Anfragen",
			input: "Eingabe ohne Cache",
			cacheRead: "Aus Cache gelesen",
			cacheWrite: "In Cache geschrieben",
			output: "Ausgabe",
			cacheShare: "Aus Cache / gesamte Eingabe",
			context: "Letzte Eingabe / Kontextfenster",
			attempts: "CLI-Versuche",
			launches: "CLI-Starts",
			history: "Abweichender Verlauf",
			config: "Abweichende Einstellungen",
			media: "Medien verhinderten Wiederverwendung",
			bypass: "Wiederverwendung übersprungen",
			tools: "Werkzeugergebnisse · nur Text",
			results: "Ergebnisse",
			chars: "Zeichen",
			largest: "Größtes Ergebnis (Zeichen)",
			toolsNote: "Eine Gruppe umfasst alle neuen Werkzeugergebnisse einer abgeschlossenen Anfrage, ohne erneut gesendeten Verlauf.",
		},
	},
	"performance-text",
);

export function PerformancePane({ session }: SidePartProps<undefined>) {
	const { t } = useMessages(performanceMessages);
	const hold = useHeld(ClaudePerformance, { session }, READ);
	if (hold.kind === "failed") return <ErrorLine text={hold.error} />;
	if (hold.kind === "loading") return <p className={styles.pane}>{t("loading")}</p>;
	if (hold.kind === "unavailable") return <p className={styles.pane}>{hold.why ?? t("noAccess")}</p>;
	if (!hold.held.can.configure) return <p className={styles.pane}>{t("noAccess")}</p>;
	const { stats } = hold.held.data;
	return (
		<div className={styles.pane}>
			{Object.values(stats).some((value) => value > 0) ? <Dashboard stats={stats} /> : <p>{t("empty")}</p>}
			<p className={styles.note}>{t("scope")}</p>
		</div>
	);
}

function Dashboard({ stats }: { readonly stats: PerformanceStats }) {
	const { t } = useMessages(performanceMessages);
	const totalInput = stats.input + stats.cacheRead + stats.cacheWrite;
	const timings = [
		[t("firstToken"), stats.firstTokenMs, stats.firstTokenCount],
		[t("warmFirst"), stats.warmFirstMs, stats.warmFirstCount],
		[t("coldFirst"), stats.coldFirstMs, stats.coldFirstCount],
		[t("auth"), stats.authMs, stats.authCount],
		[t("prepare"), stats.prepareMs, stats.prepareCount],
		[t("coldWait"), stats.coldMs, stats.coldCount],
		[t("warmWait"), stats.warmMs, stats.warmCount],
		[t("rewrite"), stats.rewriteMs, stats.rewriteCount],
	] as const;
	return (
		<>
			<section className={styles.requests}>
				<h3>{t("requests")}</h3>
				<Counts
					rows={[
						[t("completed"), stats.completed],
						[t("failed"), stats.failed],
						[t("aborted"), stats.aborted],
						[t("warm"), stats.warm],
						[t("cold"), stats.cold],
						[t("fallback"), stats.fallback],
					]}
				/>
				<Share label={t("reuse")} amount={stats.warm} total={stats.completed} />
				{stats.toolBatches > 0 && (
					<Share label={t("toolReuse")} amount={stats.warmToolBatches} total={stats.toolBatches} />
				)}
			</section>
			<section>
				<table className={styles.timings}>
					<thead>
						<tr>
							<th>{t("timing")}</th>
							<th>{t("average")}</th>
							<th>{t("samples")}</th>
						</tr>
					</thead>
					<tbody>
						{timings.map(([label, ms, count]) => (
							<tr key={label}>
								<th scope="row">{label}</th>
								<td>{count ? t("duration", ms / count) : "—"}</td>
								<td>{t("count", count)}</td>
							</tr>
						))}
					</tbody>
				</table>
				<p className={styles.note}>{t("timingNote")}</p>
			</section>
			<section>
				<h3>{t("tokens")}</h3>
				<Counts
					rows={[
						[t("input"), stats.input],
						[t("cacheWrite"), stats.cacheWrite],
						[t("cacheRead"), stats.cacheRead],
						[t("output"), stats.output],
					]}
				/>
				{stats.reasoningOutput > 0 && (
					<Share label={t("reasoning")} amount={stats.reasoning} total={stats.reasoningOutput} />
				)}
				<Share label={t("cacheShare")} amount={stats.cacheRead} total={totalInput} />
				<Share label={t("context")} amount={stats.lastInput} total={stats.lastWindow} />
			</section>
			<section>
				<h3>{t("attempts")}</h3>
				<Counts
					rows={[
						[t("launches"), stats.launches],
						[t("history"), stats.historyMiss],
						[t("config"), stats.configMiss],
						[t("media"), stats.mediaMiss],
						[t("bypass"), stats.bypass],
					]}
				/>
			</section>
			<section>
				<h3>{t("tools")}</h3>
				<Counts
					rows={[
						[t("results"), stats.toolResults],
						[t("chars"), stats.toolChars],
						[t("largest"), stats.largestToolChars],
						[t("batch"), stats.largestBatchChars],
						[t("large", LARGE_BATCH_CHARS), stats.largeBatches],
					]}
				/>
				<p className={styles.note}>{t("toolsNote")}</p>
				{stats.largeBatches > 0 && stats.cacheWrite > 0 && (
					<>
						<Share label={t("batchWrites")} amount={stats.largeBatchWrites} total={stats.cacheWrite} />
						<p className={styles.note}>{t("advice")}</p>
					</>
				)}
			</section>
		</>
	);
}

function Counts({ rows }: { readonly rows: readonly [string, number][] }) {
	const { t } = useMessages(performanceMessages);
	return (
		<dl className={styles.counts}>
			{rows.map(([label, count]) => (
				<div key={label}>
					<dt>{label}</dt>
					<dd>{t("count", count)}</dd>
				</div>
			))}
		</dl>
	);
}

function Share({ label, amount, total }: { readonly label: string; readonly amount: number; readonly total: number }) {
	const { t } = useMessages(performanceMessages);
	const ratio = total > 0 ? amount / total : undefined;
	return (
		<div className={styles.share}>
			<span>{label}</span>
			<span>
				{t("count", amount)} / {total ? t("count", total) : "—"}
				{ratio !== undefined && <strong>{t("share", ratio)}</strong>}
			</span>
			<div className={styles.track} aria-hidden="true">
				<div style={{ width: `${Math.min(ratio ?? 0, 1) * 100}%` }} />
			</div>
		</div>
	);
}
