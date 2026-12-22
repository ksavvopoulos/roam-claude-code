// Only the machine owner may opt in. Agents inherit providers, so check the Pi's
// entire audience again for each authorization, not just at creation time.
import {
	type Ctx,
	constant,
	defineFacet,
	epochNow,
	invalid,
	method,
	obj,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	until,
} from "@earendil-works/pi-roam/v1";
import { ModelProviderInfo, ModelsRefreshedAt, type PromptCache } from "@earendil-works/pi-roam/v1/providers";
import { RolePersons, Things, thingServer } from "@earendil-works/pi-roam/v1/server";
import { ModelDefinitions, ModelRows, modelInfo, modelRows } from "@earendil-works/pi-roam/v1/server/providers";
import { ClaudeCode } from "./contract.ts";
import { MODELS, NAME, PROVIDER } from "./models.ts";
import { claudePlugin } from "./plugin.ts";
import { checkLogin } from "./transport/login.ts";

const Catalog = claudePlugin.local("catalog", {
	version: 1,
	params: {},
	members: { rows: ModelRows, info: ModelProviderInfo, checked: ModelsRefreshedAt, refresh: method(obj({})) },
});
const summaries = MODELS.map(modelInfo);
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
		const refresh = async (signal?: AbortSignal) => {
			const signedIn = await checkLogin(signal).then(
				() => true,
				() => false,
			);
			signal?.throwIfAborted();
			info.set({ ...info.value, status: signedIn ? "signedIn" : "signInAgain" });
			checked.set({ kind: "refreshed", at: epochNow() });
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
				self.derive([info], ([value]) => (value.status === "signedIn" ? summaries : [])),
			),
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
		{ kind: ClaudeCode.name, definition: async (_thing, id) => MODELS.find((m) => m.id === id) },
	]);
});
