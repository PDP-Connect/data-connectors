// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";

export const SENDER_LIMIT = 500;
export const SENDER_SAMPLE_LIMIT = 32;
const ALIAS_LIMIT = 32;
export interface SenderSample {
	readonly fingerprint: string;
	readonly sent_at: string;
	readonly text_fingerprint: string;
}
export interface SenderIdentity {
	readonly id_name: string;
	readonly current: string;
	readonly aliases: readonly string[];
	readonly sample: readonly SenderSample[];
}
export interface SenderObservation {
	count: number;
	author: string;
	text: string | null;
}
export interface SenderEvidence {
	textCounts: Map<string, number>;
	matches: Map<string, SenderObservation>;
}

/** Short replies are not evidence of a person's identity. Normalizing only
 * the uniqueness check errs on the side of treating repeated text as common;
 * matching still requires the exact existing time-and-text fingerprint. */
export function distinctiveTextFingerprint(content: string): string | null {
	const normalized = content.trim().replace(/\s+/gu, " ").toLowerCase();
	if (
		[...normalized.replace(/\s/gu, "")].length < 12 &&
		normalized.split(" ").length < 3
	)
		return null;
	return createHash("sha256").update(normalized).digest("hex").slice(0, 32);
}
export function smallestSamples(
	samples: readonly SenderSample[],
): SenderSample[] {
	const map = new Map(samples.map((s) => [s.fingerprint, s]));
	return [...map.values()]
		.sort((a, b) => a.fingerprint.localeCompare(b.fingerprint))
		.slice(0, SENDER_SAMPLE_LIMIT);
}

export function decodeSenders(raw: unknown): SenderIdentity[] {
	if (!Array.isArray(raw)) return [];
	const ids = new Set<string>(),
		current = new Set<string>();
	return raw.slice(0, SENDER_LIMIT).flatMap((row) => {
		if (!row || typeof row !== "object") return [];
		const {
			id_name,
			current: name,
			aliases,
			sample,
		} = row as Partial<SenderIdentity>;
		if (
			typeof id_name !== "string" ||
			id_name.length > 250 ||
			typeof name !== "string" ||
			name.length > 200 ||
			!name ||
			ids.has(id_name) ||
			current.has(name) ||
			!Array.isArray(aliases) ||
			!Array.isArray(sample)
		)
			return [];
		ids.add(id_name);
		current.add(name);
		return [
			{
				id_name,
				current: name,
				aliases: [
					...new Set(
						aliases.filter((a) => typeof a === "string" && a.length <= 200),
					),
				].slice(-ALIAS_LIMIT),
				sample: smallestSamples(
					sample.filter(
						(s) =>
							s &&
							typeof s.fingerprint === "string" &&
							/^[a-f0-9]+$/.test(s.fingerprint) &&
							s.fingerprint.length <= 64 &&
							typeof s.sent_at === "string" &&
							s.sent_at.length === 24 &&
							typeof s.text_fingerprint === "string" &&
							/^[a-f0-9]{32}$/.test(s.text_fingerprint),
					),
				),
			},
		];
	});
}

export function resolveSenders(
	chatId: string,
	prior: readonly SenderIdentity[],
	present: ReadonlySet<string>,
	candidates: ReadonlyMap<string, readonly SenderSample[]>,
	evidence: SenderEvidence,
	period: { first: string | null; last: string | null },
): { entries: SenderIdentity[]; names: Map<string, string> } {
	const entries = [...prior];
	const names = new Map<string, string>();
	const used = new Set(prior.map((p) => p.id_name));
	const old = prior.filter((p) => !present.has(p.current));
	const fresh = [...candidates.keys()].filter(
		(p) => p && !prior.some((s) => s.current === p),
	);
	const byOld = new Map<SenderIdentity, string[]>(),
		byNew = new Map<string, SenderIdentity[]>();
	const { first, last } = period;
	if (first && last)
		for (const o of old) {
			const wanted = o.sample.filter(
				(s) => first <= s.sent_at && s.sent_at <= last,
			);
			if (wanted.length < 3) continue;
			for (const n of fresh) {
				if (
					!wanted.every((s) => {
						const found = evidence.matches.get(s.fingerprint);
						return (
							found?.count === 1 &&
							found.author === n &&
							found.text === s.text_fingerprint &&
							evidence.textCounts.get(s.text_fingerprint) === 1
						);
					})
				)
					continue;
				byOld.set(o, [...(byOld.get(o) ?? []), n]);
				byNew.set(n, [...(byNew.get(n) ?? []), o]);
			}
		}
	const matched = new Map<string, SenderIdentity>();
	for (const [o, matches] of byOld) {
		const n = matches[0];
		if (n && matches.length === 1 && byNew.get(n)?.length === 1)
			matched.set(n, o);
	}
	// Keep stored names only for present current names or unambiguous matches.
	// A reused historical name is a new sender unless the old samples prove
	// a return after its current name disappeared.
	for (const name of present) {
		if (!name) continue;
		const direct = prior.find((p) => p.current === name);
		const previous = direct ?? matched.get(name);
		const ownSamples = (candidates.get(name) ?? []).filter(
			(s) =>
				evidence.textCounts.get(s.text_fingerprint) === 1 &&
				evidence.matches.get(s.fingerprint)?.count === 1 &&
				evidence.matches.get(s.fingerprint)?.author === name &&
				evidence.matches.get(s.fingerprint)?.text === s.text_fingerprint,
		);
		if (previous) {
			const at = entries.indexOf(previous);
			if (at >= 0)
				entries[at] = {
					...previous,
					current: name,
					aliases: [
						...new Set([...previous.aliases, previous.current, name]),
					].slice(-ALIAS_LIMIT),
					sample: smallestSamples([...previous.sample, ...ownSamples]),
				};
			names.set(name, previous.id_name);
			continue;
		}
		// The old name came back in an export without its renamed holder, and too
		// few samples prove it is them, such as a short older export. Its stored
		// ids carry this name, so use it as before; the saved holder stays.
		const holder = prior.find((p) => p.id_name === name);
		if (
			holder &&
			!present.has(holder.current) &&
			![...matched.values()].includes(holder)
		) {
			names.set(name, name);
			continue;
		}
		let idName = name;
		for (let i = 0; used.has(idName); i++) {
			idName =
				"\u0000sender:" +
				createHash("sha256")
					.update(JSON.stringify([chatId, name, i]))
					.digest("hex");
		}
		used.add(idName);
		names.set(name, idName);
		if (entries.length < SENDER_LIMIT)
			entries.push({
				id_name: idName,
				current: name,
				aliases: [name],
				sample: smallestSamples(ownSamples),
			});
	}
	return { entries, names };
}
