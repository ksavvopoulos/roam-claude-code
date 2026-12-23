// Only the machine owner may opt in. Agents inherit providers, so check the Pi's
// entire audience again for each authorization, not just at creation time.
import {
	type Ctx,
	constant,
	defineFacet,
	epochNow,
	invalid,
	type JsonValue,
	method,
	obj,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	unknown,
	until,
} from "@earendil-works/pi-roam/v1";
import { ModelId, ModelProviderInfo, ModelsRefreshedAt, type PromptCache } from "@earendil-works/pi-roam/v1/providers";
import { RolePersons, Things, thingServer } from "@earendil-works/pi-roam/v1/server";
import {
	ModelDefinitions,
	ModelRows,
	modelDefinition,
	modelInfo,
	modelRows,
} from "@earendil-works/pi-roam/v1/server/providers";
import { ClaudeCode } from "./contract.ts";
import { type ClaudeModel, FALLBACK_MODELS, NAME, PROVIDER } from "./models.ts";
import { claudePlugin } from "./plugin.ts";
import { discoverModels } from "./transport/discovery.ts";
import { checkLogin } from "./transport/login.ts";

const Catalog = claudePlugin.local("catalog", {
	version: 2,
	params: {},
	members: {
		rows: ModelRows,
		info: ModelProviderInfo,
		checked: ModelsRefreshedAt,
		refresh: method(obj({})),
		definition: method(obj({ model: ModelId }), unknown()),
	},
});
const cache: PromptCache = { retention: "short", warm: false };

async function soleOwner(ctx: Ctx<PiRoamPrincipal>) {
	const owner = await (await ctx.get(Things, {})).owner({}, ctx);
	const roles = await ctx.get(RolePersons, { workspace: PI_WORKSPACE });
	const people = await until(roles.persons, () => true, ctx);
	if (people.length !== 1 || people[0] !== owner) throw invalid("args", "Claude Code requires a single-user Pi.");
	return owner;
}

export default defineFacet((host, facet) => {
	// The UI reports the last local check. The worker always checks again just
	// before launching a generation, even if a different session signed out.
	host.serve(Catalog, (_params, self) => {
		const info = self.writable<ModelProviderInfo>({
			providerType: PROVIDER,
			providerName: NAME,
			method: "oauth",
			status: "signInAgain",
			catalog: { kind: "listed" },
		});
		const checked = self.writable<ModelsRefreshedAt>({ kind: "never" });
		const models = self.writable<readonly ClaudeModel[]>([]);
		// Only the latest refresh may publish, even if an earlier CLI finishes later.
		let latest = 0;
		const refresh = async (signal?: AbortSignal) => {
			const revision = ++latest;
			const login = await checkLogin(signal).catch(() => undefined);
			const found = login ? await discoverModels(login, signal) : [];
			signal?.throwIfAborted();
			if (revision !== latest) return null;
			const fallback = models.value.length ? models.value : FALLBACK_MODELS;
			models.set(!login ? [] : found.length ? found : fallback);
			info.set({ ...info.value, status: login ? "signedIn" : "signInAgain" });
			checked.set(found.length ? { kind: "refreshed", at: epochNow() } : { kind: "never" });
			return null;
		};
		self.open(
			(ctx) => refresh(ctx.abortSignal),
			() => {},
		);
		return {
			info: self.derive([info], ([value]) => value),
			checked: self.derive([checked], ([value]) => value),
			rows: modelRows(
				self,
				self.derive([models], ([items]) => items.map(modelInfo)),
			),
			definition: async ({ model }) => {
				const match = models.value.find((item) => item.id === model);
				return match ? modelDefinition(match) : null;
			},
			refresh: (_args, ctx) => refresh(ctx.abortSignal),
		};
	});
	thingServer(host, ClaudeCode, {
		making: async ({ by, workspace }, ctx) => {
			if (by.kind !== "person" || by.person !== (await soleOwner(ctx)))
				throw invalid("args", "Only the Pi owner can add Claude Code.");
			if (workspace === (await (await ctx.get(Things, {})).pi({}, ctx)))
				throw invalid("args", "Add Claude Code inside a project, not Global.");
			await checkLogin(ctx.abortSignal);
		},
		implement: ({ caller, self }) => {
			const catalog = self.get(Catalog, {});
			return {
				info: self.derive([catalog.info], ([value]) => value),
				models: self.list("models", catalog.rows).value,
				authorize: async (_args, ctx) => {
					if (caller.kind !== "agent") throw invalid("args", "Only a session agent can request a model.");
					await soleOwner(ctx);
					// An authorization marker, never a credential. The CLI authenticates itself.
					return { auth: { apiKey: "local-claude-cli" }, source: NAME };
				},
				signInAgain: async () => {
					throw invalid("args", "Use claude auth login on the Pi server.");
				},
				modelsRefreshedAt: self.derive([catalog.checked], ([value]) => value),
				refreshModels: async (_args, ctx) => {
					if (caller.kind !== "person" || caller.person !== (await soleOwner(ctx)))
						throw invalid("args", "Owner only.");
					await catalog.refresh({}, ctx);
					return null;
				},
				promptCache: constant(cache),
				setPromptCache: async () => {
					throw invalid("args", "Cache warming is disabled for Claude Code.");
				},
			};
		},
	});
	facet.contribute(ModelDefinitions, [
		{
			kind: ClaudeCode.name,
			definition: async (_thing, model, ctx) => {
				const catalog = await ctx.get(Catalog, {});
				return ((await catalog.definition({ model }, ctx)) ?? undefined) as JsonValue | undefined;
			},
		},
	]);
});
