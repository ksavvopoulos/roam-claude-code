// Rewrites Claude Code's Messages request before the relay forwards it, so
// that consecutive generations share a stable prompt-cache prefix.
//
// Whether continuing or replaying history, Claude Code adds per-request
// content: account reminders in the newest user message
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
import { isDeepStrictEqual } from "node:util";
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
function hasBlockMarker(block: unknown): block is Block & { cache_control: unknown } {
	return isBlock(block) && "cache_control" in block;
}

function withoutBlockMarker(block: unknown): unknown {
	if (!hasBlockMarker(block)) return block;
	const { cache_control: _marker, ...rest } = block;
	return rest;
}

function withoutBlockMarkers(content: unknown): unknown {
	return Array.isArray(content) && content.some(hasBlockMarker) ? content.map(withoutBlockMarker) : content;
}

function withLastBlockMarked(blocks: unknown[]): unknown[] {
	return blocks.map((block, index) => {
		const clean = withoutBlockMarker(block);
		return index === blocks.length - 1 && isBlock(clean) ? { ...clean, cache_control: BREAKPOINT } : clean;
	});
}

function withBreakpoint(message: RequestMessage): RequestMessage {
	const blocks = asBlocks(message.content);
	return isBlock(blocks.at(-1)) ? { ...message, content: withLastBlockMarked(blocks) } : message;
}

function contentText(content: unknown): string {
	return asBlocks(content)
		.map((block) => (isBlock(block) && typeof block.text === "string" ? block.text : ""))
		.join("");
}

/** Index after the system messages that follow the first user message. */
function leadingSystemEnd(messages: readonly RequestMessage[]): number {
	const end = messages.findIndex((message, index) => index > 0 && message.role !== "system");
	return end < 0 ? messages.length : end;
}

function initialSystems(messages: readonly RequestMessage[]): RequestMessage[] | undefined {
	const end = leadingSystemEnd(messages);
	const systems = messages.slice(1, end);
	if (end < messages.length) {
		const last = messages.findLastIndex((message) => message.role !== "system");
		for (let index = last + 1; index < messages.length; index++) systems.push(messages[index]!);
	}
	return systems.length ? systems : undefined;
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
	return blocks.reduce<number>((count, block) => (isBlock(block) && block.type === "image" ? count + 1 : count), 0);
}

/**
 * Match canonical blocks in order to Claude Code's blocks of the same type and
 * drop whatever Claude Code added. Images keep Claude Code's copy, which may be
 * downscaled and followed by a coordinate note. Claude Code removes the oldest
 * images of a long conversation to fit its media limits; those stay removed,
 * with its placeholder note.
 */
function alignCanonicalContent(canonical: readonly unknown[], wire: readonly unknown[], where: string): unknown[] {
	const output: unknown[] = [];
	let cursor = 0;
	let removed = countImages(canonical) - countImages(wire);
	// An omitted image need not have a placeholder. Don't consume later blocks
	// looking for one once we've passed the last such note.
	const lastNote = removed > 0 ? wire.findLastIndex(isMediaRemovedNote) : -1;
	for (const [blockIndex, block] of canonical.entries()) {
		if (!isBlock(block)) throw new Error(`Claude Code request has an invalid canonical block in ${where}.`);
		if (block.type === "image" && removed > 0) {
			removed--;
			if (cursor <= lastNote) {
				while (!isMediaRemovedNote(wire[cursor])) cursor++;
				output.push(withoutCacheControl(wire[cursor++]));
			}
			continue;
		}
		while (cursor < wire.length) {
			const candidate = wire[cursor];
			if (
				isBlock(candidate) &&
				candidate.type === block.type &&
				(block.type !== "tool_result" || candidate.tool_use_id === block.tool_use_id)
			) {
				break;
			}
			cursor++;
		}
		if (cursor === wire.length) throw new Error(`Claude Code request lost a ${String(block.type)} block in ${where}.`);
		const native = wire[cursor++] as Block;
		if (block.type === "image") {
			output.push(withoutCacheControl(native));
			// Roam's own note after an image it resized is canonical and matched as text.
			if (isImageScaleNote(wire[cursor]) && !isImageScaleNote(canonical[blockIndex + 1])) {
				output.push(withoutCacheControl(wire[cursor++]));
			}
		} else if (block.type === "tool_result" && Array.isArray(block.content) && Array.isArray(native.content)) {
			output.push({ ...block, content: alignCanonicalContent(block.content, native.content, where) });
		} else {
			// The rewrite only reads these blocks before serializing the result.
			output.push(block);
		}
	}
	return output;
}

/** Replace every user message's content with Roam's canonical content for it. */
function restoreCanonicalUserContent(
	messages: readonly RequestMessage[],
	frames: readonly NativeFrame[],
): RequestMessage[] {
	const canonical = frames.filter((frame) => frame.type === "user");
	const userCount = messages.reduce((count, message) => (message.role === "user" ? count + 1 : count), 0);
	if (userCount !== canonical.length) {
		throw new Error(`Claude Code request has ${userCount} user messages where Roam's history has ${canonical.length}.`);
	}
	const users = canonical.entries();
	return messages.map((message) => {
		if (message.role !== "user") return message;
		const [ordinal, frame] = users.next().value!;
		const wire = asBlocks(message.content);
		const content = alignCanonicalContent(frame.message.content, wire, `user message ${ordinal}`);
		// Keep Claude Code's breakpoint on this message even if it marked a dropped block.
		const marker = (wire.findLast((block) => isBlock(block) && block.cache_control) as Block | undefined)
			?.cache_control;
		const last = content.at(-1);
		if (marker && isBlock(last)) content[content.length - 1] = { ...last, cache_control: marker };
		return { ...message, content };
	});
}

const DATE_REMINDER = /^Today's date is \d{4}-\d{2}-\d{2}\.$/u;

function dateReminderText(block: unknown): string | undefined {
	const text = isBlock(block) && block.type === "text" && typeof block.text === "string" ? block.text.trim() : "";
	return DATE_REMINDER.test(text) ? text : undefined;
}

/**
 * Drop repeats of the leading environment, and move only the newest changed
 * date to the end of the request so the cached prefix stays the same.
 */
function stableSystemMessages(messages: readonly RequestMessage[]): RequestMessage[] {
	const end = leadingSystemEnd(messages);
	const leading = messages
		.slice(1, end)
		.map((message) => contentText(message.content))
		.join("\n");
	const output = messages.slice(0, end);
	const dates: string[] = [];
	for (let index = end; index < messages.length; index++) {
		const message = messages[index]!;
		if (message.role !== "system") {
			output.push(message);
			continue;
		}
		const text = contentText(message.content);
		if (text && leading.includes(text)) continue;
		const blocks = asBlocks(message.content);
		const rest = blocks.filter((block) => {
			const date = dateReminderText(block);
			if (date) dates.push(date);
			return !date;
		});
		if (rest.length === blocks.length) output.push(message);
		else if (rest.length) output.push({ ...message, content: rest });
	}
	const newest = dates.at(-1);
	if (newest && !leading.includes(newest)) output.push({ role: "system", content: newest });
	return output;
}

/**
 * Anthropic allows four breakpoints and Claude Code's system prompt uses two.
 * Keep the environment message's marker until a previous query exists, then
 * mark that previous query and the newest non-system message. Never mark the
 * trailing system messages: they move on the next turn.
 */
function withReplayBreakpoints(messages: readonly RequestMessage[]): RequestMessage[] {
	const final = messages.findLastIndex((message) => message.role !== "system");
	const recentUsers: number[] = [];
	for (let index = final; index >= 0 && recentUsers.length < 3; index--) {
		if (messages[index]!.role === "user") recentUsers.push(index);
	}
	const previous = recentUsers.length === 3 ? recentUsers[1] : undefined;
	return messages.map((message, index) => {
		if (index === previous || index === final) return withBreakpoint(message);
		if (message.role === "system") {
			const environment = index === 1 && previous === undefined && index < final;
			return environment ? message : { ...message, content: withoutCacheControl(message.content) };
		}
		const content = withoutBlockMarkers(message.content);
		return content === message.content ? message : { ...message, content };
	});
}

function withSystemInjections(
	messages: readonly RequestMessage[],
	injections: readonly NativeSystemInjection[],
): readonly RequestMessage[] {
	if (!injections.length) return messages;
	const groups = Map.groupBy(injections, (item) => item.beforeAssistant);
	const placed: RequestMessage[] = [];
	const append = (boundary: number | null) => {
		const group = groups.get(boundary);
		if (!group) return;
		for (const { content } of group) placed.push({ role: "system", content });
	};
	let assistants = 0;
	for (const message of messages) {
		if (message.role === "assistant") append(assistants++);
		placed.push(message);
	}
	if (injections.some((item) => item.beforeAssistant !== null && item.beforeAssistant >= assistants)) {
		throw new Error("Claude Code request lost an assistant boundary needed by system history.");
	}
	append(null);
	return placed;
}

/** One system-prompt breakpoint: the tools carry the other one in native mode. */
function withLeadingSystemBreakpoint(system: unknown): unknown {
	return Array.isArray(system) ? withLastBlockMarked(system) : system;
}

// A warm CLI already holds the inert tool denial. A late follow-up from that
// call can look like the next request, even with the right tool_use_id. Require
// proof that the CLI has consumed THIS input before substituting Roam's results.
// restoreCanonicalUserContent drops the extra text block on this and later turns.
function validateContinuation(messages: RequestMessage[], frames: readonly NativeFrame[], marker: string): void {
	const last = messages.findLast((message) => message.role === "user");
	if (!asBlocks(last?.content).some((block) => isBlock(block) && block.type === "text" && block.text === marker)) {
		throw new Error("Claude Code did not consume the continuation.");
	}
	const assistants = frames.filter((frame) => frame.type === "assistant").values();
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		const expected = assistants.next().value?.message.content;
		const wire = asBlocks(message.content);
		if (!expected || expected.length !== wire.length || !expected.every((block, i) => matchesBlock(block, wire[i]))) {
			throw new Error("Claude Code changed assistant history.");
		}
	}
	if (!assistants.next().done) throw new Error("Claude Code changed assistant history.");
}

// The Messages stream tags a direct tool call with caller: {type: "direct"}.
// Claude Code drops exactly that metadata when serializing assistant history.
// Allow only its omission, never a changed caller or a change inside tool input.
function matchesBlock(expected: unknown, wire: unknown): boolean {
	const actual = withoutBlockMarker(wire);
	if (
		isBlock(expected) &&
		expected.type === "tool_use" &&
		isBlock(actual) &&
		!("caller" in actual) &&
		isDeepStrictEqual(expected.caller, { type: "direct" })
	) {
		const { caller: _caller, ...rest } = expected;
		return isDeepStrictEqual(rest, actual);
	}
	return isDeepStrictEqual(expected, actual);
}

// Keep only the pinned environment for the reply, not the incoming body.
export interface RewrittenRequest {
	body: Buffer;
	initialSystemMessages?: readonly unknown[];
}

export function rewriteRequest(
	body: Buffer,
	frames: readonly NativeFrame[],
	initialSystemMessages: readonly unknown[] | undefined,
	native?: NativeTranscriptPlan,
	continuationMarker?: string,
): RewrittenRequest {
	const payload = JSON.parse(body.toString("utf8")) as { messages?: RequestMessage[]; system?: unknown };
	const messages = payload.messages;
	if (!Array.isArray(messages) || messages[0]?.role !== "user") {
		throw new Error("Claude Code request is missing its initial user message.");
	}
	if (continuationMarker) validateContinuation(messages, frames, continuationMarker);
	const canonical = restoreCanonicalUserContent(messages, frames);
	// Without a stored snapshot, use the one this request will be stored with.
	// Otherwise the next request moves the trailing date and misses the cache.
	const snapshot = initialSystemMessages?.length ? initialSystemMessages : initialSystems(messages);
	const pinned = snapshot
		? [canonical[0]!, ...(snapshot as readonly RequestMessage[]), ...canonical.slice(leadingSystemEnd(canonical))]
		: canonical;
	const stable = stableSystemMessages(pinned);
	const injected = native ? withSystemInjections(stable, native.systemInjections) : stable;
	const rewritten = snapshot || native ? withReplayBreakpoints(injected) : injected;
	const encoded = Buffer.from(
		JSON.stringify({
			...payload,
			messages: rewritten,
			...(native ? { tools: native.requestTools, system: withLeadingSystemBreakpoint(payload.system) } : {}),
		}),
	);
	return { body: encoded, initialSystemMessages: snapshot };
}
