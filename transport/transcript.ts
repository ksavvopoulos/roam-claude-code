import { createHash } from "node:crypto";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageDiagnostic,
	getDeclaredTools,
	getInitialSystemMessage,
	hasToolRedefinitions,
	type ImageContent,
	type Message,
	type Model,
	renderSystemMessageUpdate,
	type SystemMessage,
	type TextContent,
	type Tool,
	type ToolResultMessage,
} from "@earendil-works/pi-roam/v1/worker";
import type { NativeContentBlock, NativeFrame, NativeMessage } from "./native-types.ts";

export const TOOL_PREFIX = "mcp__pi__";
export const NATIVE_REPLAY_DIAGNOSTIC = "claude-code.native-assistant.v1";
export const NATIVE_TOOL_CHANGES_BETA = "mid-conversation-tool-changes-2026-07-01";
export const INLINE_TOOLS_BETA = "inline-tools-2026-09-15";

// Keeps the deferred-tool prompt scaffolding stable from the first request on.
const DEFERRED_TOOL_PLACEHOLDER = {
	name: "__pi_deferred_placeholder__",
	description: "Reserved placeholder. Never available. Never call this.",
	input_schema: { type: "object", properties: {}, required: [] },
	defer_loading: true,
};

export interface NativeSystemInjection {
	/** Insert immediately before this zero-based assistant message, or at the request tail. */
	beforeAssistant: number | null;
	content: Record<string, unknown>[];
}

/** Anthropic's cache-preserving form of a transcript's later system and tool changes. */
export interface NativeTranscriptPlan {
	inline?: boolean;
	requestTools: Record<string, unknown>[];
	systemInjections: NativeSystemInjection[];
}

interface ReplayCarrier {
	version: 1;
	message: NativeMessage;
	projection: AssistantProjection;
	/** Claude Code's environment system messages from the conversation's first request. */
	initialSystemMessages?: unknown[];
}

interface AssistantProjection {
	text: string;
	toolCalls: Array<{ id: string; name: string; input: Record<string, unknown> }>;
}

function sanitizeSurrogates(text: string): string {
	return text.replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
}

function nativeToolUseId(id: string): string {
	return id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
}

/**
 * Like pi-ai's transformMessages: skip aborted or errored assistant turns and
 * their results, and answer any tool call left without a result.
 */
function pairToolCalls(messages: Message[]): Message[] {
	const output: Message[] = [];
	const pending = new Map<string, string>();
	const close = () => {
		for (const [id, name] of pending) {
			output.push({
				role: "toolResult",
				toolCallId: id,
				toolName: name,
				content: [{ type: "text", text: "No result provided" }],
				isError: true,
				timestamp: Date.now(),
			});
		}
		pending.clear();
	};
	for (const message of messages) {
		if (message.role === "toolResult") {
			if (pending.delete(message.toolCallId)) output.push(message);
			continue;
		}
		if (message.role !== "system") close();
		if (message.role === "assistant") {
			if (message.stopReason === "error" || message.stopReason === "aborted") continue;
			for (const block of message.content) if (block.type === "toolCall") pending.set(block.id, block.name);
		}
		output.push(message);
	}
	close();
	return output;
}

// Use the same short name in the inventory and replay, independent of tool order.
function wireToolName(name: string): string {
	if (/^[A-Za-z0-9_-]{1,50}$/u.test(name)) return name;
	const digest = createHash("sha256").update(name).digest("hex").slice(0, 8);
	return `${name.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 41)}_${digest}`;
}

export function prepareMessages(messages: Message[], model: Model<Api>): Message[] {
	const toolCallIds = new Map<string, string>();
	return pairToolCalls(messages).map((message) => {
		if (message.role === "toolResult") {
			const id = toolCallIds.get(message.toolCallId);
			return id && id !== message.toolCallId ? { ...message, toolCallId: id } : message;
		}
		if (message.role !== "assistant") return message;
		toolCallIds.clear();
		if (message.provider === model.provider && message.api === model.api && message.model === model.id) {
			return message;
		}
		// Reserve original IDs first so a normalized call cannot take a later
		// sibling's valid ID. Result order need not match call order.
		const used = new Set(message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])));
		let suffix = 0;
		function distinctToolUseId(raw: string): string {
			const mapped = toolCallIds.get(raw);
			if (mapped !== undefined) return mapped;
			const base = nativeToolUseId(raw);
			let id = base;
			while (id !== raw && used.has(id)) {
				const tail = `_${++suffix}`;
				id = base.slice(0, 64 - tail.length) + tail;
			}
			used.add(id);
			toolCallIds.set(raw, id);
			return id;
		}
		return {
			...message,
			diagnostics: message.diagnostics?.filter((item) => item.type !== NATIVE_REPLAY_DIAGNOSTIC),
			content: message.content.flatMap((block): AssistantMessage["content"] => {
				// Like pi-ai, drop thinking from other models: signatures only validate
				// for their own model, and replaying it as text reads as visible reply.
				if (block.type === "thinking") return [];
				if (block.type === "text") return [{ type: "text", text: block.text }];
				const id = distinctToolUseId(block.id);
				const { thoughtSignature: _signature, ...toolCall } = block;
				return [{ ...toolCall, id }];
			}),
		};
	});
}

function clone<T>(value: T): T {
	return structuredClone(value);
}

function assistantProjection(message: AssistantMessage, copyInputs = false): AssistantProjection {
	const text: string[] = [];
	const toolCalls: AssistantProjection["toolCalls"] = [];
	for (const block of message.content) {
		if (block.type === "text") text.push(block.text);
		if (block.type === "toolCall") {
			// Borrow inputs for comparison; only the persisted diagnostic needs a snapshot.
			const input = block.arguments as Record<string, unknown>;
			toolCalls.push({ id: block.id, name: block.name, input: copyInputs ? clone(input) : input });
		}
	}
	return { text: text.join("").trim(), toolCalls };
}

function isReplayCarrier(value: unknown): value is ReplayCarrier {
	if (!value || typeof value !== "object") return false;
	const carrier = value as Partial<ReplayCarrier>;
	return carrier.version === 1 && !!carrier.message && !!carrier.projection;
}

function replayCarrier(message: AssistantMessage): ReplayCarrier | undefined {
	const diagnostic = message.diagnostics?.find((item) => item.type === NATIVE_REPLAY_DIAGNOSTIC);
	const candidate = diagnostic?.details?.carrier;
	return isReplayCarrier(candidate) ? candidate : undefined;
}

/** The newest stored environment snapshot; it keeps the request prefix stable across processes. */
export function getInitialSystemMessages(messages: readonly Message[]): unknown[] | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role !== "assistant") continue;
		const snapshot = replayCarrier(message)?.initialSystemMessages;
		if (Array.isArray(snapshot) && snapshot.length > 0) return clone(snapshot);
	}
	return undefined;
}

function projectionsEqual(left: AssistantProjection, right: AssistantProjection): boolean {
	return JSON.stringify(left) === JSON.stringify(right);
}

function imageBlock(block: ImageContent): Record<string, unknown> {
	return {
		type: "image",
		source: { type: "base64", media_type: block.mimeType, data: block.data },
	};
}

function userContent(content: string | (TextContent | ImageContent)[]): unknown[] {
	// Claude Code drops blank text blocks from user messages, so one kept here
	// would have no counterpart in its request.
	if (typeof content === "string") return content.trim() ? [{ type: "text", text: sanitizeSurrogates(content) }] : [];
	return content
		.filter((block) => block.type !== "text" || block.text.trim())
		.map((block) =>
			block.type === "text" ? { type: "text", text: sanitizeSurrogates(block.text) } : imageBlock(block),
		);
}

function toolResultContent(message: ToolResultMessage): string | unknown[] {
	const hasImages = message.content.some((block) => block.type === "image");
	// Claude Code flattens an error tool result to one text string and drops its
	// images, so Pi's blocks would no longer line up with the request it sends.
	if (!hasImages || message.isError) {
		return sanitizeSurrogates(
			message.content
				.filter((block): block is TextContent => block.type === "text")
				.map((block) => block.text)
				.join("\n"),
		);
	}
	return message.content.map((block) =>
		block.type === "text" ? { type: "text", text: sanitizeSurrogates(block.text) } : imageBlock(block),
	);
}

function canonicalAssistantContent(message: AssistantMessage): NativeContentBlock[] {
	const blocks: NativeContentBlock[] = [];
	for (const block of message.content) {
		if (block.type === "text" && block.text.trim()) {
			blocks.push({ type: "text", text: sanitizeSurrogates(block.text) });
		} else if (block.type === "thinking" && block.thinking.trim() && block.thinkingSignature) {
			if (block.redacted) {
				blocks.push({ type: "redacted_thinking", data: block.thinkingSignature });
			} else {
				blocks.push({
					type: "thinking",
					thinking: sanitizeSurrogates(block.thinking),
					signature: block.thinkingSignature,
				});
			}
		} else if (block.type === "toolCall") {
			blocks.push({
				type: "tool_use",
				id: block.id,
				name: `${TOOL_PREFIX}${wireToolName(block.name)}`,
				input: clone(block.arguments) as Record<string, unknown>,
			});
		}
	}
	return blocks;
}

function assistantContent(message: AssistantMessage): NativeContentBlock[] {
	// At max_tokens the only output can be signed thinking. Claude Code
	// omits that unfinished turn and merges the surrounding user inputs.
	// Mirror it only in replay (including system-boundary counting), never
	// edit Roam's transcript or discard a partial answer or tool call.
	if (message.stopReason === "length" && message.content.every((block) => block.type === "thinking")) return [];
	const carrier = replayCarrier(message);
	if (carrier && projectionsEqual(assistantProjection(message), carrier.projection)) {
		return clone(carrier.message.content);
	}

	// A changed projection must not restore stale signed thinking. For messages
	// produced by this provider without a carrier (for example an old session),
	// canonical signed blocks are still the best available replay.
	if (carrier) {
		return canonicalAssistantContent({
			...message,
			content: message.content.filter((block) => block.type !== "thinking"),
		});
	}
	return canonicalAssistantContent(message);
}

export function prepareFrames(messages: Message[]): NativeFrame[] {
	const frames: NativeFrame[] = [];

	for (const message of messages) {
		if (message.role === "system") continue;

		let role: "user" | "assistant";
		let blocks: unknown[];
		let model: string | undefined;

		if (message.role === "user") {
			role = "user";
			blocks = userContent(message.content);
		} else if (message.role === "assistant") {
			role = "assistant";
			blocks = assistantContent(message);
			// Claude Code strips signed thinking from replayed turns whose model it can't confirm.
			// Prefer the model that answered: aliases like "default" can't be confirmed and may move.
			model = message.responseModel ?? message.model;
		} else {
			role = "user";
			blocks = [
				{
					type: "tool_result",
					tool_use_id: message.toolCallId,
					content: toolResultContent(message),
					is_error: message.isError,
				},
			];
		}

		if (blocks.length === 0) continue;
		const previous = frames.at(-1);
		if (role === "user" && previous?.type === "user") {
			previous.message.content.push(...blocks);
		} else {
			frames.push({ type: role, message: { role, content: blocks, ...(model && { model }) } });
		}
	}

	const final = frames.at(-1);
	if (!final || final.type !== "user" || final.message.content.length === 0) {
		throw new Error("Claude Code history must end in a non-empty user or tool-result message");
	}

	for (let index = 0; index < frames.length - 1; index++) {
		if (frames[index]?.type === "user") frames[index]!.shouldQuery = false;
	}
	return frames;
}

function withoutNullVariant(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(withoutNullVariant);
	if (!schema || typeof schema !== "object") return schema;

	const input = schema as Record<string, unknown>;
	const output: Record<string, unknown> = Object.fromEntries(
		Object.entries(input).map(([key, value]) => [key, withoutNullVariant(value)]),
	);

	if (Array.isArray(output.type) && output.type.includes("null")) {
		const remaining = output.type.filter((value) => value !== "null");
		output.type = remaining.length === 1 ? remaining[0] : remaining;
	}

	if (Array.isArray(output.anyOf)) {
		const nonNull = output.anyOf.filter(
			(branch) => !(branch && typeof branch === "object" && (branch as Record<string, unknown>).type === "null"),
		);
		if (nonNull.length === 1 && nonNull.length !== output.anyOf.length) {
			const replacement = nonNull[0];
			delete output.anyOf;
			if (replacement && typeof replacement === "object") Object.assign(output, replacement);
		}
	}
	return output;
}

export function normalizeInputSchema(schema: unknown): Record<string, unknown> {
	const normalized = withoutNullVariant(schema) as Record<string, unknown>;
	for (const key of ["oneOf", "allOf", "anyOf"]) delete normalized[key];
	if (!normalized.type) normalized.type = "object";
	if (normalized.type === "object" && (!normalized.properties || typeof normalized.properties !== "object")) {
		normalized.properties = {};
	}
	return normalized;
}

export interface ToolManifestEntry {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

export function prepareTools(tools: Tool[]): {
	manifest: ToolManifestEntry[];
	/** Anthropic tool definitions, as Claude Code declares the inert inventory. */
	nativeTools: Record<string, unknown>[];
	/** Claude Code wire name (without `TOOL_PREFIX`) to the Pi tool name. */
	piNames: Map<string, string>;
} {
	const piNames = new Map<string, string>();
	const manifest: ToolManifestEntry[] = [];

	for (const tool of tools) {
		const wireName = wireToolName(tool.name);
		if (piNames.has(wireName)) throw new Error(`Duplicate Claude Code tool name: ${wireName}`);
		piNames.set(wireName, tool.name);
		const schema = normalizeInputSchema(tool.parameters);
		manifest.push({ name: wireName, description: tool.description, inputSchema: schema });
	}
	const nativeTools = manifest.map((entry) => ({
		name: `${TOOL_PREFIX}${entry.name}`,
		description: entry.description,
		input_schema: entry.inputSchema,
	}));
	return { manifest, nativeTools, piNames };
}

function nativeSystemBlocks(message: SystemMessage, inline: boolean): Record<string, unknown>[] {
	const text = renderSystemMessageUpdate(message);
	const reference = (tool: { name: string }) => ({ type: "tool_reference", name: `${TOOL_PREFIX}${wireToolName(tool.name)}` });
	const added = message.toolsAdded ?? [];
	// The SDK's inline form replaces a definition by name in a single block.
	// Removing it in the same update would withdraw the replacement too.
	const replacements = inline ? new Set(added.map((tool) => tool.name)) : undefined;
	const removed = (message.toolsRemoved ?? []).filter((tool) => !replacements?.has(tool.name));
	const additions = inline
		? prepareTools(added).nativeTools.map((definition) => ({ type: "tool_definition", definition }))
		: added.map(reference);
	return [
		...(text ? [{ type: "text", text: sanitizeSurrogates(text) }] : []),
		...removed.map((tool) => ({ type: "tool_removal", tool: reference(tool) })),
		...additions.map((tool) => ({ type: "tool_addition", tool })),
	];
}

function hasAssistantContent(message: AssistantMessage): boolean {
	// Counting boundaries does not need to reconstruct or copy a turn when
	// both the stored and canonical forms are nonempty, even after an edit.
	const carrier = replayCarrier(message);
	if (!carrier || carrier.message.content?.length) {
		for (const block of message.content) {
			if (block.type === "toolCall" || (block.type === "text" && block.text.trim())) return true;
		}
	}
	// Empty or thinking-only turns can depend on projection validation.
	return assistantContent(message).length > 0;
}

function systemInjections(messages: Message[], inline: boolean): NativeSystemInjection[] {
	const injections: NativeSystemInjection[] = [];
	const pending: NativeSystemInjection["content"][] = [];
	const lastSystem = messages.findLastIndex((message) => message.role === "system");
	let assistants = 0;
	for (let index = 1; index < messages.length; index++) {
		if (index > lastSystem && !pending.length) break;
		const message = messages[index]!;
		if (message.role === "system") {
			const blocks = nativeSystemBlocks(message, inline);
			if (blocks.length) pending.push(blocks);
		} else if (message.role === "assistant" && hasAssistantContent(message)) {
			// Pending changes attach to the next assistant with replayable content.
			for (const content of pending) injections.push({ beforeAssistant: assistants, content });
			pending.length = 0;
			assistants++;
		}
	}
	for (const content of pending) injections.push({ beforeAssistant: null, content });
	return injections;
}

/**
 * Keep later system prompt and tool changes where they happened instead of
 * collapsing them into the first request's prefix. The request declares the
 * initial tools with a cache breakpoint, then a deferred placeholder. Normally
 * later tools are deferred and referenced by name. When a name changes meaning,
 * follow pi-ai's inline-tools format so each turn sees its original definition.
 * `currentTools`, if supplied, is prepareTools(getCurrentTools(messages)).
 */
export function prepareNativeTranscript(
	messages: Message[],
	currentTools?: ReturnType<typeof prepareTools>,
): NativeTranscriptPlan | undefined {
	const initialTools = getInitialSystemMessage(messages)?.toolsAdded ?? [];
	if (initialTools.length === 0) return undefined;
	const inline = hasToolRedefinitions(messages);
	const declared = inline ? initialTools : getDeclaredTools(messages);
	// With redefinitions ruled out, matching Pi names in declaration order
	// also means matching definitions. Removals can shrink or reorder the set.
	const matchesCurrent =
		!inline &&
		currentTools &&
		currentTools.manifest.length === declared.length &&
		declared.every((tool, index) => currentTools.piNames.get(currentTools.manifest[index]!.name) === tool.name);
	const { nativeTools } = matchesCurrent ? currentTools : prepareTools(declared);
	// Keyed by Pi name: tool changes and replayed calls carry Pi names; the wire name may be an alias.
	const nativeByName = new Map(declared.map((tool, index) => [tool.name, nativeTools[index]!]));
	const initialNames = new Set(initialTools.map((tool) => tool.name));
	// Decorate fresh outer definitions; the normalized schemas are read-only.
	const requestTools: Record<string, unknown>[] = initialTools.map((tool, index) => ({
		...nativeByName.get(tool.name)!,
		...(index === initialTools.length - 1 ? { cache_control: { type: "ephemeral", ttl: "1h" } } : {}),
	}));
	requestTools.push(clone(DEFERRED_TOOL_PLACEHOLDER));
	for (const tool of declared) {
		if (!initialNames.has(tool.name)) requestTools.push({ ...nativeByName.get(tool.name)!, defer_loading: true });
	}
	return { inline, requestTools, systemInjections: systemInjections(messages, inline) };
}

export function makeReplayDiagnostic(
	message: NativeMessage,
	output: AssistantMessage,
	initialSystemMessages?: readonly unknown[],
) {
	// Frames came from JSON. Keep only the replay data, not account/session metadata.
	return {
		type: NATIVE_REPLAY_DIAGNOSTIC,
		timestamp: Date.now(),
		details: {
			carrier: {
				version: 1,
				message: { role: "assistant", content: clone(message.content) },
				projection: assistantProjection(output, true),
				...(initialSystemMessages?.length ? { initialSystemMessages: clone(initialSystemMessages) } : {}),
			},
		},
	} as unknown as AssistantMessageDiagnostic;
}
