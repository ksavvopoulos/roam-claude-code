// Rewrites Claude Code's Messages request before the relay forwards it, so
// that consecutive generations share a stable prompt-cache prefix.
//
// Each generation replays Roam's history into a fresh Claude Code process,
// which adds per-request content: account reminders in the newest user message
// or tool result, and environment and date system messages at moving
// positions. Left alone, the newest turn changes on the next request and the
// cache is written again from there. This module:
//   - rebuilds every user message from Roam's canonical frames;
//   - pins the environment system messages of the conversation's first request
//     (stored in the replay carrier) after the first user message;
//   - drops repeated system messages and keeps only the newest date reminder at
//     the end; and
//   - places the conversation cache breakpoints on the previous and newest
//     queries; and
//   - for models with native mid-conversation tool changes, declares Roam's
//     tools in their stable native form and injects later system prompt and
//     tool changes before the assistant messages that followed them.
//
// Adapted from pi-claude-code (see LICENSE).
import type { NativeFrame } from "./native-types.ts";
import type { NativeSystemInjection, NativeTranscriptPlan } from "./transcript.ts";

interface RequestMessage {
	role?: string;
	content?: unknown;
}

type Block = Record<string, unknown>;

const BREAKPOINT = { type: "ephemeral", ttl: "1h" } as const;

function isBlock(value: unknown): value is Block {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function asBlocks(content: unknown): unknown[] {
	if (Array.isArray(content)) return content;
	return typeof content === "string" ? [{ type: "text", text: content }] : [];
}

export function withoutCacheControl(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(withoutCacheControl);
	if (!isBlock(value)) return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => key !== "cache_control")
			.map(([key, child]) => [key, withoutCacheControl(child)]),
	);
}

/** Block level only: a cache_control key inside a tool call's input is the model's own data. */
function withoutBlockMarkers(content: unknown): unknown {
	if (!Array.isArray(content)) return content;
	return content.map((block) => {
		if (!isBlock(block) || !("cache_control" in block)) return block;
		const { cache_control: _marker, ...rest } = block;
		return rest;
	});
}

function withBreakpoint(message: RequestMessage): RequestMessage {
	const blocks = withoutBlockMarkers(asBlocks(message.content)) as unknown[];
	const last = blocks.at(-1);
	if (!isBlock(last)) return message;
	return { ...message, content: [...blocks.slice(0, -1), { ...last, cache_control: { ...BREAKPOINT } }] };
}

function contentText(content: unknown): string {
	return asBlocks(content)
		.map((block) => (isBlock(block) && typeof block.text === "string" ? block.text : ""))
		.join("");
}

function requestMessages(body: Buffer | undefined): RequestMessage[] | undefined {
	if (!body) return undefined;
	try {
		const payload = JSON.parse(body.toString("utf8")) as { messages?: unknown };
		return Array.isArray(payload.messages) ? (payload.messages as RequestMessage[]) : undefined;
	} catch {
		return undefined;
	}
}

/** Index after the system messages that follow the first user message. */
function leadingSystemEnd(messages: readonly RequestMessage[]): number {
	const end = messages.findIndex((message, index) => index > 0 && message.role !== "system");
	return end < 0 ? messages.length : end;
}

function leadingSystemText(messages: readonly RequestMessage[]): string {
	return messages
		.slice(1, leadingSystemEnd(messages))
		.map((message) => contentText(message.content))
		.join("\n");
}

/**
 * Claude Code's environment system messages as sent with the conversation's
 * first request: those after the first user message, plus a trailing date
 * reminder when the request replayed an older history.
 */
export function deriveInitialSystemMessages(body: Buffer | undefined): unknown[] | undefined {
	const messages = requestMessages(body);
	if (messages?.[0]?.role !== "user") return undefined;
	const end = leadingSystemEnd(messages);
	const trailing = messages.slice(end).reverse();
	const tailLength = trailing.findIndex((message) => message.role !== "system");
	const tail = tailLength < 0 ? [] : messages.slice(messages.length - tailLength);
	const systems = [...messages.slice(1, end), ...tail];
	return systems.length ? structuredClone(systems) : undefined;
}

/** Claude Code's note after an image it downscaled, mapping coordinates to the original. */
function isImageScaleNote(block: unknown): boolean {
	return (
		isBlock(block) &&
		block.type === "text" &&
		typeof block.text === "string" &&
		/^\[Image: original \d+x\d+/u.test(block.text)
	);
}

/** Claude Code's note in place of an image it removed to stay under its media limits. */
function isMediaRemovedNote(block: unknown): boolean {
	return (
		isBlock(block) &&
		block.type === "text" &&
		typeof block.text === "string" &&
		block.text.startsWith("[media removed: request limit.")
	);
}

function countImages(blocks: readonly unknown[]): number {
	return blocks.filter((block) => isBlock(block) && block.type === "image").length;
}

/**
 * Match canonical blocks in order to Claude Code's blocks of the same type and
 * drop whatever Claude Code added. Images keep Claude Code's copy, which may be
 * downscaled and followed by a coordinate note. Claude Code removes the oldest
 * images of a long conversation to fit its media limits; those stay removed,
 * with its placeholder note.
 */
function alignCanonicalContent(canonical: readonly unknown[], wire: readonly unknown[], where: string): unknown[] {
	interface State {
		output: unknown[];
		cursor: number;
		removed: number;
	}
	const initial: State = { output: [], cursor: 0, removed: Math.max(0, countImages(canonical) - countImages(wire)) };
	const final = canonical.reduce<State>((state, block, blockIndex) => {
		if (!isBlock(block)) throw new Error(`Claude Code request has an invalid canonical block in ${where}.`);
		if (block.type === "image" && state.removed > 0) {
			const note = wire.findIndex((candidate, position) => position >= state.cursor && isMediaRemovedNote(candidate));
			return note < 0
				? { ...state, removed: state.removed - 1 }
				: {
						output: [...state.output, withoutCacheControl(wire[note])],
						cursor: note + 1,
						removed: state.removed - 1,
					};
		}
		const index = wire.findIndex(
			(candidate, position) =>
				position >= state.cursor &&
				isBlock(candidate) &&
				candidate.type === block.type &&
				(block.type !== "tool_result" || candidate.tool_use_id === block.tool_use_id),
		);
		if (index < 0) throw new Error(`Claude Code request lost a ${String(block.type)} block in ${where}.`);
		const native = wire[index] as Block;
		if (block.type === "image") {
			// Roam's own note after an image it resized is canonical and matched as text.
			const note = isImageScaleNote(wire[index + 1]) && !isImageScaleNote(canonical[blockIndex + 1]);
			return {
				...state,
				output: [
					...state.output,
					withoutCacheControl(native),
					...(note ? [withoutCacheControl(wire[index + 1])] : []),
				],
				cursor: index + (note ? 2 : 1),
			};
		}
		const rebuilt =
			block.type === "tool_result" && Array.isArray(block.content) && Array.isArray(native.content)
				? { ...structuredClone(block), content: alignCanonicalContent(block.content, native.content, where) }
				: structuredClone(block);
		return { ...state, output: [...state.output, rebuilt], cursor: index + 1 };
	}, initial);
	return final.output;
}

/** Replace every user message's content with Roam's canonical content for it. */
function restoreCanonicalUserContent(
	messages: readonly RequestMessage[],
	frames: readonly NativeFrame[],
): RequestMessage[] {
	const canonical = frames.filter((frame) => frame.type === "user");
	const userCount = messages.filter((message) => message.role === "user").length;
	if (userCount !== canonical.length) {
		throw new Error(`Claude Code request has ${userCount} user messages where Roam's history has ${canonical.length}.`);
	}
	return messages.map((message, index) => {
		if (message.role !== "user") return message;
		const ordinal = messages.slice(0, index).filter((item) => item.role === "user").length;
		const wire = asBlocks(message.content);
		const content = alignCanonicalContent(canonical[ordinal]!.message.content, wire, `user message ${ordinal}`);
		// Keep Claude Code's breakpoint on this message even if it marked a dropped block.
		const marker = (wire.findLast((block) => isBlock(block) && block.cache_control) as Block | undefined)
			?.cache_control;
		const last = content.at(-1);
		return marker && isBlock(last)
			? { ...message, content: [...content.slice(0, -1), { ...last, cache_control: structuredClone(marker) }] }
			: { ...message, content };
	});
}

/**
 * Drop later system messages that only repeat the leading ones, such as the
 * date reminder Claude Code appends after the newest message of a replay.
 */
function withoutRepeatedSystemMessages(messages: readonly RequestMessage[]): RequestMessage[] {
	const end = leadingSystemEnd(messages);
	const leading = leadingSystemText(messages);
	return messages.filter((message, index) => {
		if (index < end || message.role !== "system") return true;
		const text = contentText(message.content);
		return !text || !leading.includes(text);
	});
}

const DATE_REMINDER = /^Today's date is \d{4}-\d{2}-\d{2}\.$/u;

function dateReminderText(block: unknown): string | undefined {
	const text = isBlock(block) && block.type === "text" && typeof block.text === "string" ? block.text.trim() : "";
	return DATE_REMINDER.test(text) ? text : undefined;
}

/**
 * After the date changes, keep only the newest date reminder, at the end of the
 * request after the final breakpoint, so the cached prefix stays the same.
 */
function withDateReminderAtEnd(messages: readonly RequestMessage[]): RequestMessage[] {
	const end = leadingSystemEnd(messages);
	const isLater = (message: RequestMessage, index: number) => index >= end && message.role === "system";
	const dates = messages.flatMap((message, index) =>
		isLater(message, index)
			? asBlocks(message.content)
					.map(dateReminderText)
					.filter((date) => date !== undefined)
			: [],
	);
	const output = messages.flatMap((message, index) => {
		if (!isLater(message, index)) return [message];
		const blocks = asBlocks(message.content);
		const rest = blocks.filter((block) => dateReminderText(block) === undefined);
		if (rest.length === blocks.length) return [message];
		return rest.length ? [{ ...message, content: rest }] : [];
	});
	const newest = dates.at(-1);
	if (!newest || leadingSystemText(messages).includes(newest)) return output;
	return [...output, { role: "system", content: newest }];
}

/**
 * Anthropic allows four breakpoints and Claude Code's system prompt uses two.
 * Keep the environment message's marker until a previous query exists, then
 * mark that previous query and the newest non-system message. Never mark the
 * trailing system messages: they move on the next turn.
 */
function withReplayBreakpoints(messages: readonly RequestMessage[]): RequestMessage[] {
	const userIndexes = messages.flatMap((message, index) => (message.role === "user" ? [index] : []));
	const previous = userIndexes.length >= 3 ? userIndexes.at(-2) : undefined;
	const final = messages.findLastIndex((message) => message.role !== "system");
	return messages.map((message, index) => {
		if (index === previous || index === final) return withBreakpoint(message);
		if (message.role === "system") {
			const environment = index === 1 && previous === undefined && index < final;
			return environment ? message : { ...message, content: withoutCacheControl(message.content) };
		}
		return { ...message, content: withoutBlockMarkers(message.content) };
	});
}

function withSystemInjections(
	messages: readonly RequestMessage[],
	injections: readonly NativeSystemInjection[],
): RequestMessage[] {
	const system = (injection: NativeSystemInjection): RequestMessage => ({
		role: "system",
		content: structuredClone(injection.content),
	});
	const assistants = messages.filter((message) => message.role === "assistant").length;
	if (injections.some((item) => item.beforeAssistant !== null && item.beforeAssistant >= assistants)) {
		throw new Error("Claude Code request lost an assistant boundary needed by system history.");
	}
	const before = (ordinal: number) =>
		injections.filter((item) => item.beforeAssistant === ordinal).map(system);
	const placed = messages.flatMap((message, index) => {
		if (message.role !== "assistant") return [message];
		const ordinal = messages.slice(0, index).filter((item) => item.role === "assistant").length;
		return [...before(ordinal), message];
	});
	return [...placed, ...injections.filter((item) => item.beforeAssistant === null).map(system)];
}

/** One system-prompt breakpoint: the tools carry the other one in native mode. */
function withLeadingSystemBreakpoint(system: unknown): unknown {
	if (!Array.isArray(system) || system.length === 0) return system;
	const blocks = withoutBlockMarkers(system) as unknown[];
	const last = blocks.at(-1);
	return isBlock(last) ? [...blocks.slice(0, -1), { ...last, cache_control: { ...BREAKPOINT } }] : blocks;
}

export function rewriteRequest(
	body: Buffer,
	frames: readonly NativeFrame[],
	initialSystemMessages: readonly unknown[] | undefined,
	native?: NativeTranscriptPlan,
): Buffer {
	const payload = JSON.parse(body.toString("utf8")) as { messages?: RequestMessage[]; system?: unknown };
	const messages = payload.messages;
	if (!Array.isArray(messages) || messages[0]?.role !== "user") {
		throw new Error("Claude Code request is missing its initial user message.");
	}
	const canonical = restoreCanonicalUserContent(messages, frames);
	// Without a stored snapshot, use the one this request will be stored with.
	// Otherwise the next request moves the trailing date and misses the cache.
	const snapshot = initialSystemMessages?.length ? initialSystemMessages : deriveInitialSystemMessages(body);
	const pinned = snapshot
		? [
				canonical[0]!,
				...(structuredClone(snapshot) as RequestMessage[]),
				...canonical.slice(leadingSystemEnd(canonical)),
			]
		: canonical;
	const stable = withDateReminderAtEnd(withoutRepeatedSystemMessages(pinned));
	const injected = native ? withSystemInjections(stable, native.systemInjections) : stable;
	const rewritten = snapshot || native ? withReplayBreakpoints(injected) : injected;
	return Buffer.from(
		JSON.stringify({
			...payload,
			messages: rewritten,
			...(native
				? { tools: structuredClone(native.requestTools), system: withLeadingSystemBreakpoint(payload.system) }
				: {}),
		}),
	);
}
