// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Messages that stand in more than one transcript.
 *
 * When a person continues a session, Claude Code copies earlier messages into
 * the new file under the same message id, and names the new session in them. A
 * message can also stand in a main transcript and in one of its sub-agents. The
 * id is the record key, so each copy needs a key of its own.
 *
 * One conversation keeps the plain key: the one whose transcript starts first.
 * If the start times are equal, a main transcript goes before a sub-agent, and
 * then the greater name wins, which is the one that earlier versions left under
 * the plain key. Nothing appended to a file changes this order, so the outcome
 * is the same whichever file is read first. Every other conversation gets a key
 * made from its name and the message id. A copy never gets the plain key later.
 *
 * To find copies without reading every file again, each position carries a
 * small mark: the ids of the first, the earliest and the last message, and the
 * time span. A copied part mostly starts or ends with one of them.
 */

import { createHash } from "node:crypto";
import { basename } from "node:path";
import {
	type LocalJsonlFile,
	openLocalJsonl,
} from "../../packages/polyfill-connectors/src/local-jsonl-file.ts";
import type {
	ClaudeChildFileCursorV1,
	ClaudeChildStream,
	ClaudeCopies,
	ClaudeLineRange,
	ClaudeOwedLines,
	ClaudeTranscriptMark,
} from "./types.ts";

const CHUNK_BYTES = 64 * 1024;
/** How much of the start and of the end of a file without a mark is looked at. */
const HEAD_BYTES = 16 * 1024;
const TAIL_BYTES = 8 * 1024;
/** A first or last line can be long; this ends the search for a whole one. */
const MAX_PEEK_BYTES = 4 * 1024 * 1024;
/** Reads while looking for one time inside a large file. */
const PROBE_BYTES = 16 * 1024;
/** Up to this size, one whole read costs less than a few such looks. */
const WHOLE_READ_BYTES = 8 * PROBE_BYTES;
const MAX_PROBES_PER_FILE = 4;
const MAX_FILES_PER_PROBE = 16;
/** Files passed over, because they ended too early, in the search for those. */
const MAX_FILES_PASSED = 1000;
/** Marks kept of transcripts that are gone. */
export const MAX_GONE_MARKS = 1000;

/** The conversation a record belongs to. */
export function conversationOf(
	sessionId: string,
	subagentSessionId: string | null,
): string {
	return subagentSessionId ? `${sessionId}/${subagentSessionId}` : sessionId;
}

/** The key of a copied message in `conversation`; a UUID, as the schema asks. */
export function copyKey(uuid: string, conversation: string): string {
	const hex = createHash("sha256")
		.update(`claude_code copy\0${conversation}\0${uuid}`)
		.digest("hex");
	const variant = ((Number.parseInt(hex.charAt(16), 16) & 3) | 8).toString(16);
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** 53 bits of a message id. Equal ones are compared in full before use. */
function shortHash(text: string): number {
	let a = 0xdeadbeef;
	let b = 0x41c6ce57;
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		a = Math.imul(a ^ code, 2654435761);
		b = Math.imul(b ^ code, 1597334677);
	}
	a =
		Math.imul(a ^ (a >>> 16), 2246822507) ^
		Math.imul(b ^ (b >>> 13), 3266489909);
	b =
		Math.imul(b ^ (b >>> 16), 2246822507) ^
		Math.imul(a ^ (a >>> 13), 3266489909);
	return 4294967296 * (2097151 & b) + (a >>> 0);
}

export function inRanges(
	ranges: readonly ClaudeLineRange[],
	offset: number,
): boolean {
	let low = 0;
	let high = ranges.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		const range = ranges[middle];
		if (!range || offset < range[0]) high = middle;
		else if (offset >= range[1]) low = middle + 1;
		else return true;
	}
	return false;
}

/** The conversation that keeps the plain key of a copied line, if it is one. */
function ownerAt(
	copies: readonly ClaudeCopies[] | undefined,
	offset: number,
): string | undefined {
	return copies?.find(({ ranges }) => inRanges(ranges, offset))?.of;
}

export function isCopyAt(
	copies: readonly ClaudeCopies[] | undefined,
	offset: number,
): boolean {
	return ownerAt(copies, offset) !== undefined;
}

// ─── Reading ────────────────────────────────────────────────────────────

interface Line {
	end: number;
	hash: number | null;
	isMessage: boolean;
	sessionId: string | null;
	start: number;
	timestamp: string | null;
	uuid: string | null;
}

function parseLine(bytes: Buffer, start: number): Line | undefined {
	let value: unknown;
	try {
		value = JSON.parse(bytes.toString("utf8"));
	} catch {
		return undefined;
	}
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return undefined;
	const { sessionId, timestamp, type, uuid } = value as Record<string, unknown>;
	const id = typeof uuid === "string" && uuid ? uuid : null;
	return {
		end: start + bytes.length + 1,
		hash: id === null ? null : shortHash(id),
		isMessage: type === "user" || type === "assistant",
		sessionId: typeof sessionId === "string" && sessionId ? sessionId : null,
		start,
		timestamp: typeof timestamp === "string" ? timestamp : null,
		uuid: id,
	};
}

/**
 * Give each whole line of `[from, to)` and return the offset after the last
 * one.
 */
async function readLines(
	file: LocalJsonlFile,
	from: number,
	to: number,
	onLine: (bytes: Buffer, start: number) => void,
): Promise<number> {
	let position = from;
	let lineStart = from;
	let pending: Buffer[] = [];
	while (position < to) {
		const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, to - position));
		const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
		if (bytesRead === 0) break;
		position += bytesRead;
		let rest = buffer.subarray(0, bytesRead);
		for (let at = rest.indexOf(0x0a); at !== -1; at = rest.indexOf(0x0a)) {
			const line =
				pending.length > 0
					? Buffer.concat([...pending, rest.subarray(0, at)])
					: rest.subarray(0, at);
			pending = [];
			onLine(line, lineStart);
			lineStart += line.length + 1;
			rest = rest.subarray(at + 1);
		}
		if (rest.length > 0) pending.push(rest);
	}
	return lineStart;
}

async function startsWithSaved(
	file: LocalJsonlFile,
	prior: ClaudeChildFileCursorV1,
): Promise<boolean> {
	const hash = createHash("sha256");
	const end = prior.committed_offset_bytes;
	const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
	for (let position = 0; position < end; ) {
		const { bytesRead } = await file.read(
			buffer,
			0,
			Math.min(buffer.length, end - position),
			position,
		);
		if (bytesRead === 0) return false;
		hash.update(buffer.subarray(0, bytesRead));
		position += bytesRead;
	}
	return hash.digest("hex") === prior.committed_prefix_sha256;
}

// ─── One project folder ─────────────────────────────────────────────────

export interface CopySource {
	forcedSessionId: string | null;
	path: string;
	prior: ClaudeChildFileCursorV1 | undefined;
	/** Plain bytes; undefined when the file cannot be looked at. */
	size: number | undefined;
	/** False for a new or grown file that this run will not reach. */
	willBeRead: boolean;
}

/** What is known of the copies in one file. */
export interface SettledCopies {
	copies: ClaudeCopies[];
	/** The file was looked at as a new one, whatever its position says. */
	fromStart: boolean;
	mark: ClaudeTranscriptMark;
	owed: ClaudeOwedLines | undefined;
}

export interface AbsentTranscript {
	conversation: string;
	mark: ClaudeTranscriptMark;
}

export interface CopyTelemetry {
	/** Bytes read to look for copies. */
	bytesRead: number;
	/** Known files whose lines were compared, because they share a message. */
	filesReadAgain: number;
}

interface Transcript {
	conversation: string;
	fromStart: boolean;
	/** Every id of the file is in `hashes`. */
	complete: boolean;
	hashes: number[];
	/** Every id up to this time is in `hashes`. */
	knownUntil: string | null;
	involved: boolean;
	isSubagent: boolean;
	/** Looked at in this run, as opposed to known by its mark only. */
	looked: boolean;
	mark: ClaudeTranscriptMark | undefined;
	probes: { hash: number; timestamp: string }[];
	source: CopySource;
	/** Its lines with an id, once it was read for them. */
	lines: Holding[] | undefined;
	unreadable: boolean;
}

interface Holding {
	conversation: string;
	end: number;
	/** The saved owner, when this line was already sent as a copy. */
	savedOwner: string | undefined;
	/** This line was sent, and compared with the other files at that time. */
	wasSettled: boolean;
	wasSent: boolean;
	index: number;
	hash: number;
	owner: string | undefined;
	resend: boolean;
	start: number;
	timestamp: string | null;
	transcript: Transcript;
	uuid: string;
}

export function fileConversation(
	path: string,
	forcedSessionId: string | null,
): string {
	const name = basename(path).replace(/\.jsonl$/, "");
	return forcedSessionId ? conversationOf(forcedSessionId, name) : name;
}

const emptyMark = (): ClaudeTranscriptMark => ({
	at: 0,
	earliest: null,
	first: null,
	last: null,
	since: null,
	start: null,
	until: null,
});

function addToMark(mark: ClaudeTranscriptMark, line: Line): void {
	if (line.timestamp) {
		mark.start ??= line.timestamp;
		if (line.hash !== null && (!mark.since || line.timestamp < mark.since)) {
			mark.since = line.timestamp;
			mark.earliest = line.hash;
		}
		if (!mark.until || line.timestamp > mark.until) mark.until = line.timestamp;
	}
	if (line.hash !== null && line.isMessage) {
		mark.first ??= line.hash;
		mark.last = line.hash;
	}
}

const idsOf = ({ earliest, first, last }: ClaudeTranscriptMark): number[] =>
	[...new Set([first, earliest, last])].filter((hash) => hash !== null);

/** Remember where a copied part can start: at the start, or where time goes back. */
function addProbe(transcript: Transcript, line: Line, latest: string | null) {
	if (
		line.hash !== null &&
		line.timestamp &&
		transcript.probes.length < MAX_PROBES_PER_FILE &&
		(transcript.probes.length === 0 ||
			(latest !== null && line.timestamp < latest))
	)
		transcript.probes.push({ hash: line.hash, timestamp: line.timestamp });
}

function comesBefore(
	a: { conversation: string; start: string | null; isSubagent: boolean },
	b: { conversation: string; start: string | null; isSubagent: boolean },
): boolean {
	if (a.start !== b.start)
		return a.start !== null && (b.start === null || a.start < b.start);
	if (a.isSubagent !== b.isSubagent) return b.isSubagent;
	return a.conversation > b.conversation;
}

/** Join the lines that `pick` names, when no other line with an id is between. */
function rangesOf(
	lines: readonly Holding[],
	pick: (line: Holding) => boolean,
): ClaudeLineRange[] {
	const ranges: ClaudeLineRange[] = [];
	let lastIndex = -2;
	for (const line of lines) {
		if (!pick(line)) continue;
		const last = ranges.at(-1);
		if (last && line.index === lastIndex + 1) last[1] = line.end;
		else ranges.push([line.start, line.end]);
		lastIndex = line.index;
	}
	return ranges;
}

function joinRanges(
	a: readonly ClaudeLineRange[],
	b: readonly ClaudeLineRange[],
): ClaudeLineRange[] {
	const out: ClaudeLineRange[] = [];
	for (const [start, end] of [...a, ...b].sort((x, y) => x[0] - y[0])) {
		const last = out.at(-1);
		if (last && start <= last[1]) last[1] = Math.max(last[1], end);
		else out.push([start, end]);
	}
	return out;
}

/**
 * Files that were in use at `time`, and are not known in full up to then: the
 * main transcript of a sub-agent first, then the ones that began last.
 */
function filesAt(
	byStart: readonly Transcript[],
	time: string,
	parent: Transcript | undefined,
): Transcript[] {
	const isInUse = ({ knownUntil, mark }: Transcript): boolean =>
		(mark?.since ?? time) <= time &&
		(mark?.until ?? "") >= time &&
		!(knownUntil && time < knownUntil);
	const found = parent && isInUse(parent) ? [parent] : [];
	let low = 0;
	let high = byStart.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if ((byStart[middle]?.mark?.since ?? "") <= time) low = middle + 1;
		else high = middle;
	}
	const last = Math.max(0, low - MAX_FILES_PASSED);
	for (let i = low - 1; i >= last; i -= 1) {
		const file = byStart[i];
		if (!file || file === parent || !isInUse(file)) continue;
		found.push(file);
		if (found.length >= MAX_FILES_PER_PROBE) break;
	}
	return found;
}

class Folder {
	readonly #absent: readonly AbsentTranscript[];
	readonly #telemetry: CopyTelemetry;
	readonly #transcripts: Transcript[];

	constructor(
		sources: readonly CopySource[],
		absent: readonly AbsentTranscript[],
		telemetry: CopyTelemetry,
	) {
		this.#telemetry = telemetry;
		this.#transcripts = sources.map((source) => ({
			complete: false,
			conversation: fileConversation(source.path, source.forcedSessionId),
			fromStart: false,
			hashes: [],
			knownUntil: null,
			lines: undefined,
			involved: false,
			isSubagent: source.forcedSessionId !== null,
			looked: false,
			mark: source.prior?.mark && { ...source.prior.mark },
			probes: [],
			source,
			unreadable: source.size === undefined,
		}));
		const present = new Set(this.#transcripts.map((t) => t.conversation));
		this.#absent = absent.filter((one) => !present.has(one.conversation));
	}

	/** A file that changes or fails here is left to the scan, which reports it. */
	async #open<T>(
		transcript: Transcript,
		action: (file: LocalJsonlFile) => Promise<T>,
	): Promise<T | undefined> {
		if (transcript.unreadable) return undefined;
		try {
			const opened = await openLocalJsonl(transcript.source.path);
			const file: LocalJsonlFile = {
				close: () => opened.close(),
				compressedBytes: opened.compressedBytes,
				read: async (...args) => {
					const result = await opened.read(...args);
					this.#telemetry.bytesRead += result.bytesRead;
					return result;
				},
				stat: () => opened.stat(),
				statPath: () => opened.statPath(),
			};
			try {
				return await action(file);
			} finally {
				await file.close();
			}
		} catch {
			transcript.unreadable = true;
			return undefined;
		}
	}

	/** Read a file whole; `lines` also gets each line with an id. */
	async #readWhole(
		transcript: Transcript,
		file: LocalJsonlFile,
		onLine?: (line: Line) => void,
	): Promise<void> {
		const mark = emptyMark();
		const hashes = new Set<number>();
		transcript.probes = [];
		mark.at = await readLines(
			file,
			0,
			transcript.source.size ?? 0,
			(bytes, start) => {
				const line = parseLine(bytes, start);
				if (!line) return;
				addProbe(transcript, line, mark.until);
				addToMark(mark, line);
				if (line.hash !== null) hashes.add(line.hash);
				onLine?.(line);
			},
		);
		transcript.mark = mark;
		transcript.hashes = [...hashes];
		transcript.complete = true;
	}

	/** The start, the end, and what no run has read yet, of a file without a mark. */
	async #peek(
		transcript: Transcript,
		file: LocalJsonlFile,
		prior: ClaudeChildFileCursorV1,
	): Promise<void> {
		const size = transcript.source.size ?? 0;
		const known = Math.min(size, prior.committed_offset_bytes);
		if (size <= HEAD_BYTES + TAIL_BYTES || file.compressedBytes !== undefined) {
			await this.#readWhole(transcript, file);
			return;
		}
		const mark = emptyMark();
		const hashes = new Set<number>();
		const take = (bytes: Buffer, start: number): void => {
			const line = parseLine(bytes, start);
			if (!line) return;
			addProbe(transcript, line, mark.until);
			addToMark(mark, line);
			if (line.hash !== null) hashes.add(line.hash);
		};
		let headEnd = 0;
		for (let bytes = HEAD_BYTES; ; bytes *= 4) {
			const to = Math.min(size, bytes);
			headEnd = await readLines(file, headEnd, to, take);
			if (mark.first !== null || to === size || bytes >= MAX_PEEK_BYTES) break;
		}
		const head = hashes.size;
		transcript.knownUntil = mark.until;
		for (let bytes = TAIL_BYTES; ; bytes *= 4) {
			const from = Math.max(headEnd, Math.min(known, size) - bytes);
			let first = from > headEnd;
			await readLines(file, from, size, (line, start) => {
				// The first line starts before `from`.
				if (first) first = false;
				else take(line, start);
			});
			if (hashes.size > head || from === headEnd || bytes >= MAX_PEEK_BYTES)
				break;
		}
		// What the run reads later is compared then, so only whole lines count.
		mark.at =
			size === known ? known : await this.#lastLineEnd(file, known, size);
		transcript.mark = mark;
		transcript.hashes = [...hashes];
	}

	async #lastLineEnd(
		file: LocalJsonlFile,
		from: number,
		to: number,
	): Promise<number> {
		return readLines(file, from, to, () => undefined);
	}

	/** Read the new lines of a file with a mark. */
	async #readNewLines(
		transcript: Transcript,
		file: LocalJsonlFile,
		prior: ClaudeChildFileCursorV1,
		mark: ClaudeTranscriptMark,
	): Promise<void> {
		if (!(await startsWithSaved(file, prior))) {
			transcript.fromStart = true;
			await this.#readWhole(transcript, file);
			return;
		}
		const hashes = new Set<number>();
		mark.at = await readLines(
			file,
			mark.at,
			transcript.source.size ?? 0,
			(bytes, start) => {
				const line = parseLine(bytes, start);
				if (!line) return;
				addProbe(transcript, line, mark.until);
				addToMark(mark, line);
				if (line.hash !== null) hashes.add(line.hash);
			},
		);
		transcript.hashes = [...hashes];
	}

	async #look(transcript: Transcript): Promise<void> {
		const { prior, size = 0, willBeRead } = transcript.source;
		const mark = transcript.mark;
		const changed =
			!prior ||
			size < prior.committed_offset_bytes ||
			(size !== prior.observed_size_bytes &&
				size > prior.committed_offset_bytes);
		if (changed && !willBeRead) return;
		if (!changed && mark && mark.at >= prior.committed_offset_bytes) return;
		await this.#open(transcript, async (file) => {
			if (!prior || size < prior.committed_offset_bytes) {
				transcript.fromStart = true;
				await this.#readWhole(transcript, file);
			} else if (mark) {
				await this.#readNewLines(transcript, file, prior, mark);
			} else {
				transcript.fromStart = changed && !(await startsWithSaved(file, prior));
				if (transcript.fromStart) await this.#readWhole(transcript, file);
				else await this.#peek(transcript, file, prior);
			}
			transcript.looked = true;
		});
	}

	/** The first line with a time that starts after `from` and ends before `to`. */
	async #timedLineAfter(
		file: LocalJsonlFile,
		from: number,
		to: number,
	): Promise<{ end: number; timestamp: string } | undefined> {
		for (let bytes = PROBE_BYTES; ; bytes *= 4) {
			const until = Math.min(to, from + bytes);
			const found: { end: number; timestamp: string }[] = [];
			let partial = true;
			await readLines(file, from, until, (line, start) => {
				if (partial) {
					partial = false;
				} else if (found.length === 0) {
					const timestamp = parseLine(line, start)?.timestamp;
					if (timestamp)
						found.push({ end: start + line.length + 1, timestamp });
				}
			});
			if (found[0] || until === to) return found[0];
		}
	}

	/** True when the file has this id near the place where its time stands. */
	async #hasAt(
		transcript: Transcript,
		probe: { hash: number; timestamp: string },
	): Promise<boolean> {
		const end = transcript.mark?.at ?? 0;
		if (transcript.complete) return transcript.hashes.includes(probe.hash);
		const found = await this.#open(transcript, async (file) => {
			if (
				(transcript.source.size ?? 0) <= WHOLE_READ_BYTES ||
				file.compressedBytes !== undefined
			) {
				await this.#readWhole(transcript, file);
				return transcript.hashes.includes(probe.hash);
			}
			let has = false;
			const compare = (bytes: Buffer, start: number): void => {
				if (!has && parseLine(bytes, start)?.hash === probe.hash) has = true;
			};
			// Lines are added in the order of time, so halve the part to look in.
			let low = 0;
			let high = end;
			let to = end;
			while (high - low > PROBE_BYTES) {
				const middle = low + Math.floor((high - low) / 2);
				const next = await this.#timedLineAfter(file, middle, high);
				if (next && next.timestamp < probe.timestamp) {
					low = middle;
				} else {
					high = middle;
					to = next?.end ?? to;
				}
			}
			// Lines written at the same moment can stand in another order.
			await readLines(
				file,
				Math.max(0, low - PROBE_BYTES),
				Math.min(end, to + PROBE_BYTES),
				compare,
			);
			return has;
		});
		return found ?? false;
	}

	/** Mark every file that shares an id with another as involved. */
	#findShared(): Set<number> {
		const withIds = this.#transcripts.filter((t) => t.hashes.length > 0);
		let count = 0;
		for (const { hashes } of withIds) count += hashes.length;
		const all = new Float64Array(count);
		let at = 0;
		for (const { hashes } of withIds) {
			all.set(hashes, at);
			at += hashes.length;
		}
		all.sort();
		const shared = new Set<number>();
		for (let i = 1; i < all.length; i += 1) {
			const hash = all[i];
			if (hash !== undefined && hash === all[i - 1]) shared.add(hash);
		}
		if (shared.size > 0)
			for (const transcript of withIds)
				transcript.involved ||= transcript.hashes.some((h) => shared.has(h));
		return shared;
	}

	/** Find known files that share a message with a file looked at now. */
	#findByMarks(): void {
		const wanted = new Map<number, Transcript[]>();
		for (const transcript of this.#transcripts) {
			if (transcript.looked || !transcript.mark) continue;
			for (const hash of idsOf(transcript.mark)) {
				const list = wanted.get(hash);
				if (list) list.push(transcript);
				else wanted.set(hash, [transcript]);
			}
		}
		if (wanted.size === 0) return;
		for (const looked of this.#transcripts) {
			if (!looked.looked) continue;
			for (const hash of looked.hashes)
				for (const known of wanted.get(hash) ?? []) {
					known.involved = true;
					looked.involved = true;
				}
		}
	}

	async #findByTime(): Promise<void> {
		const byStart = this.#transcripts
			.filter((t) => t.mark?.since && t.mark.until && !t.complete)
			.sort((a, b) => ((a.mark?.since ?? "") < (b.mark?.since ?? "") ? -1 : 1));
		if (byStart.length === 0) return;
		const mains = new Map(
			byStart.flatMap((t) => (t.isSubagent ? [] : [[t.conversation, t]])),
		);
		for (const looked of this.#transcripts) {
			if (!looked.looked) continue;
			const parent = mains.get(looked.source.forcedSessionId ?? "");
			for (const probe of looked.probes) {
				for (const other of filesAt(byStart, probe.timestamp, parent)) {
					if (other === looked || (looked.involved && other.involved)) continue;
					if (!(await this.#hasAt(other, probe))) continue;
					looked.involved = true;
					other.involved = true;
				}
			}
		}
	}

	/** Transcripts that keep their messages, but cannot be read now. */
	#withoutLines(): AbsentTranscript[] {
		return [
			...this.#absent,
			...this.#transcripts.flatMap(({ conversation, mark, unreadable }) =>
				unreadable && mark ? [{ conversation, mark }] : [],
			),
		];
	}

	/** The parts of a new file that stand in a transcript that cannot be read. */
	#absentOwners(
		absent: readonly AbsentTranscript[],
		lines: readonly Holding[],
	): void {
		for (const { conversation, mark } of absent) {
			const first = lines.findIndex(
				({ hash }) => hash === mark.first || hash === mark.earliest,
			);
			const last = lines.findLastIndex(({ hash }) => hash === mark.last);
			if (first === -1 && last === -1) continue;
			let end = last;
			if (end === -1) {
				end = first;
				for (let i = first; i < lines.length; i += 1) {
					const time = lines[i]?.timestamp;
					if (time && mark.until && time <= mark.until) end = i;
				}
			}
			for (const line of lines.slice(Math.max(0, first), end + 1)) {
				if (!line.wasSettled && line.conversation !== conversation)
					line.savedOwner ??= conversation;
			}
		}
	}

	#holdsPartOf(
		absent: readonly AbsentTranscript[],
		transcript: Transcript,
	): boolean {
		if (!transcript.looked || absent.length === 0) return false;
		const hashes = new Set(transcript.hashes);
		return absent.some(({ mark }) =>
			idsOf(mark).some((hash) => hashes.has(hash)),
		);
	}

	async #readHoldings(transcript: Transcript): Promise<Holding[]> {
		if (transcript.lines) return transcript.lines;
		const { forcedSessionId, path, prior } = transcript.source;
		const known = transcript.fromStart ? undefined : prior;
		const sent = known?.committed_offset_bytes ?? 0;
		const compared = known?.mark?.at ?? 0;
		const settled = Math.min(sent, compared);
		const subagent = forcedSessionId
			? basename(path).replace(/\.jsonl$/, "")
			: null;
		let sessionId = forcedSessionId;
		const lines: Holding[] = [];
		await this.#open(transcript, (file) =>
			this.#readWhole(transcript, file, (line) => {
				if (!forcedSessionId && line.sessionId) sessionId = line.sessionId;
				if (line.uuid === null || line.hash === null || !sessionId) return;
				lines.push({
					conversation: conversationOf(sessionId, subagent),
					end: line.end,
					hash: line.hash,
					index: lines.length,
					owner: undefined,
					resend: false,
					savedOwner:
						line.start < compared
							? ownerAt(known?.copies, line.start)
							: undefined,
					start: line.start,
					timestamp: line.timestamp,
					transcript,
					uuid: line.uuid,
					wasSent: line.start < sent,
					wasSettled: line.start < settled,
				});
			}),
		);
		if (transcript.unreadable) return [];
		transcript.lines = lines;
		return lines;
	}

	/** Give one message id, held by `lines`, its owner. */
	#decide(lines: readonly Holding[]): void {
		const conversations = new Set(lines.map((line) => line.conversation));
		const copied = new Map<string, string>();
		for (const { conversation, savedOwner } of lines)
			if (savedOwner !== undefined) copied.set(conversation, savedOwner);
		let owner: string | undefined;
		const missing = [...copied.values()].find((of) => !conversations.has(of));
		const free = lines.filter((line) => !copied.has(line.conversation));
		const settledFree = free.filter((line) => line.wasSettled);
		if (missing !== undefined && settledFree.length === 0) {
			owner = missing;
		} else {
			const placeOf = ({ conversation, transcript }: Holding) => ({
				conversation,
				isSubagent: transcript.isSubagent,
				start: transcript.mark?.start ?? null,
			});
			let best: Holding | undefined;
			for (const line of free)
				if (!best || comesBefore(placeOf(line), placeOf(best))) best = line;
			owner = best?.conversation ?? missing ?? lines[0]?.savedOwner;
		}
		// An unsettled line of another conversation was sent under the plain key,
		// so it can have replaced the one of the owner.
		const sentUnsettled = lines.some(
			(line) => line.wasSent && !line.wasSettled,
		);
		for (const line of lines) {
			const isOwner = line.conversation === owner;
			line.owner = isOwner ? undefined : owner;
			if (!line.wasSent) continue;
			const wasCopy = line.savedOwner !== undefined;
			line.resend =
				conversations.size > 1 || !isOwner
					? !line.wasSettled ||
						wasCopy === isOwner ||
						(isOwner && sentUnsettled)
					: false;
		}
	}

	async settle(): Promise<Map<string, SettledCopies>> {
		for (const transcript of this.#transcripts) await this.#look(transcript);
		const result = new Map<string, SettledCopies>();
		if (!this.#transcripts.some((t) => t.looked)) return result;

		this.#findByMarks();
		this.#findShared();
		await this.#findByTime();
		// A full read can show more files that belong together.
		for (let more = true; more; ) {
			more = false;
			const owners = new Set<string>();
			for (const { involved, source } of this.#transcripts)
				if (involved)
					for (const { of } of source.prior?.copies ?? []) owners.add(of);
			for (const transcript of this.#transcripts) {
				if (owners.has(transcript.conversation) && transcript.mark)
					transcript.involved = true;
				if (
					!transcript.involved ||
					transcript.complete ||
					transcript.unreadable
				)
					continue;
				await this.#readHoldings(transcript);
				if (transcript.unreadable) continue;
				more = true;
			}
			if (more) this.#findShared();
		}
		const shared = this.#findShared();

		const byId = new Map<string, Holding[]>();
		const lines = new Map<Transcript, Holding[]>();
		const absent = this.#withoutLines();
		for (const transcript of this.#transcripts) {
			const inAbsent = this.#holdsPartOf(absent, transcript);
			if (!(transcript.involved || inAbsent)) continue;
			const read = await this.#readHoldings(transcript);
			if (inAbsent) this.#absentOwners(absent, read);
			const kept = read.filter(
				(line) => shared.has(line.hash) || line.savedOwner !== undefined,
			);
			lines.set(transcript, kept);
			if (transcript.source.prior && !transcript.fromStart)
				this.#telemetry.filesReadAgain += 1;
			for (const line of kept) {
				const holders = byId.get(line.uuid);
				if (holders) holders.push(line);
				else byId.set(line.uuid, [line]);
			}
		}
		for (const holders of byId.values()) this.#decide(holders);

		for (const transcript of this.#transcripts) {
			const { fromStart, mark, source, unreadable } = transcript;
			const kept = lines.get(transcript);
			if (!mark || unreadable || !(transcript.looked || kept)) continue;
			const known = fromStart ? undefined : source.prior;
			let copies = known?.copies ?? [];
			let owed = known?.owed_lines;
			if (kept) {
				copies = [...new Set(kept.flatMap(({ owner }) => owner ?? []))]
					.sort()
					.map((of) => ({ of, ranges: rangesOf(kept, (l) => l.owner === of) }));
				owed = this.#owedLines(
					known,
					rangesOf(kept, (l) => l.resend),
				);
			}
			result.set(source.path, { copies, fromStart, mark, owed });
		}
		return result;
	}

	#owedLines(
		prior: ClaudeChildFileCursorV1 | undefined,
		ranges: readonly ClaudeLineRange[],
	): ClaudeOwedLines | undefined {
		if (!prior || ranges.length === 0) return prior?.owed_lines;
		// A stream that owes the whole file sends these lines with the rest.
		const streams = (["messages", "attachments"] as ClaudeChildStream[]).filter(
			(stream) => !prior.unemitted_streams?.includes(stream),
		);
		if (streams.length === 0) return prior.owed_lines;
		return {
			ranges: joinRanges(prior.owed_lines?.ranges ?? [], ranges),
			streams,
		};
	}
}

/** Find the copies in one project folder. Files that did not change cost nothing. */
export function settleCopies(
	sources: readonly CopySource[],
	absent: readonly AbsentTranscript[],
	telemetry: CopyTelemetry,
): Promise<Map<string, SettledCopies>> {
	return new Folder(sources, absent, telemetry).settle();
}
