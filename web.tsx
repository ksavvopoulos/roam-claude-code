import { Stack, Text } from "@earendil-works/elanor-react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	type MakeProps,
	MonitoringIcon,
	NeurologyIcon,
	plugin,
	RowList,
	type ThingSettingsProps,
	thingPage,
	useAction,
	useMakeState,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { ModelsRefreshedRow, ModelsRow } from "@earendil-works/pi-roam/v1/web/providers";
import { SessionParts, sidePart } from "@earendil-works/pi-roam/v1/web/transcript";
import { ClaudeCode } from "./contract.ts";
import { PerformancePane, performanceMessages } from "./performance-pane.tsx";
import { claudePlugin } from "./plugin.ts";

const performancePane = plugin(claudePlugin.name).sidePart<undefined>("performance-pane");

const messages = claudePlugin.messages({
	en: {
		title: "Claude Code Subscription",
		login: "Run claude auth login on the Pi server with Claude Pro, Max or Team. No API key is needed.",
		connected: "Last check: signed in through Claude Code · Cache warming off",
		unavailable: "Model discovery failed. Showing previous models or CLI aliases. Try Refresh models.",
		limits:
			"For a single-user Pi only. Claude usage limits and possible extra charges apply. Disable usage credits in Claude if you only want plan usage.",
	},
	de: {
		title: "Claude Code-Abonnement",
		login: "Auf dem Pi-Server claude auth login mit Claude Pro, Max oder Team ausführen. Kein API-Schlüssel erforderlich.",
		connected: "Letzte Prüfung: über Claude Code angemeldet · Cache-Aktualisierung aus",
		unavailable:
			"Modellabfrage fehlgeschlagen. Bisherige Modelle oder CLI-Aliase werden angezeigt. Bitte Modelle aktualisieren.",
		limits:
			"Nur für eine Person. Es gelten die Nutzungslimits von Claude. Um zusätzliche Gebühren zu vermeiden, Nutzungsguthaben in Claude deaktivieren.",
	},
});

function Make({ onState }: MakeProps<Record<string, never>>) {
	const { t } = useMessages(messages);
	useMakeState(onState, () => ({ kind: "ready", input: {} }), []);
	return (
		<Stack gap="small">
			<Text>{t("login")}</Text>
			<Text>{t("limits")}</Text>
		</Stack>
	);
}

const read = ["info", "models", "modelsRefreshedAt"] as const;

function Settings({ held, readOnly }: ThingSettingsProps<typeof ClaudeCode, typeof read>) {
	const { t } = useMessages(messages);
	const { info, models, modelsRefreshedAt } = held.data;
	const action = useAction(held.can.manage);
	const refresh = readOnly ? undefined : held.can.manage?.refreshModels;
	return (
		<Stack gap="small">
			<Text>{t(info.status === "signedIn" ? "connected" : "login")}</Text>
			{info.status === "signedIn" && modelsRefreshedAt.kind === "never" && <Text>{t("unavailable")}</Text>}
			<RowList>
				<ModelsRow models={models.rows} providerName={info.providerName} />
				<ModelsRefreshedRow
					refreshedAt={modelsRefreshedAt}
					refresh={
						refresh && {
							pending: action.pending,
							run: () => void action.run((ctx) => refresh({}, ctx)),
						}
					}
				/>
			</RowList>
			<ErrorLine text={action.error} />
			<Text>{t("limits")}</Text>
		</Stack>
	);
}

export default defineFacet((_host, self) => {
	thingPage(self, ClaudeCode, {
		title: messages.message("title"),
		icon: NeurologyIcon,
		configuration: true,
		views: [],
		make: { component: Make },
		settings: { component: Settings, read },
	});
	self.contribute(SessionParts, [
		sidePart({
			token: performancePane,
			title: performanceMessages.message("title"),
			icon: MonitoringIcon,
			component: PerformancePane,
		}),
	]);
	self.contribute(Translations, [...messages.translations, ...performanceMessages.translations]);
});
