// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Tools the page code shares: bytes, the little protobuf of the envelopes, and
 * what the web app left in the page. `installPageKit` is serialized and run in
 * the page, so it uses nothing from any module.
 */

/** Field number and value; an undefined value is left out. */
export type PageFields = [
	number,
	number | string | Uint8Array | PageFields | undefined,
][];

export interface Stored {
	deviceId: Uint8Array;
	encKey: Uint8Array;
	expiresAtMs: number;
	hmacKey: Uint8Array;
	registrationId: string;
	token: Uint8Array;
}

export interface Keys {
	encKey: CryptoKey;
	hmacKey: CryptoKey;
}

export interface PageKit {
	cookie(name: string): string | undefined;
	/**
	 * Cuts complete elements, at depth 3, out of a JSON text that arrives in
	 * pieces and never needs to end.
	 */
	elementCutter(): (piece: string) => unknown[];
	fieldsOf(bytes: Uint8Array): Map<number, Uint8Array>;
	fromBase64(text: string): Uint8Array<ArrayBuffer>;
	protobuf(fields: PageFields): Uint8Array<ArrayBuffer>;
	/** Null when this page is not paired. */
	readStored(): Promise<Stored | null>;
	/** AES-256-CTR, then the iv, then HMAC-SHA256 over both. */
	seal(keys: Keys, plain: Uint8Array<ArrayBuffer>): Promise<Uint8Array>;
	toBase64(bytes: Uint8Array): string;
	/** Throws when the signature is wrong. */
	unseal(keys: Keys, sealed: Uint8Array): Promise<Uint8Array>;
}

export function installPageKit(): void {
	const DB_NAME =
		/^[0-9a-f]{32}_androidmessagescommon\.storage\.IndexedDbStorage$/;
	const STORE = "objectstore";
	const ORIGIN = "https://messages.google.com";
	const utf8 = (text: string) => new TextEncoder().encode(text);

	// ─── bytes ────────────────────────────────────────────────────────────

	const toBase64 = (bytes: Uint8Array): string => {
		let binary = "";
		for (let at = 0; at < bytes.length; at += 0x80_00) {
			binary += String.fromCharCode(...bytes.subarray(at, at + 0x80_00));
		}
		return btoa(binary);
	};
	const fromBase64 = (text: string): Uint8Array<ArrayBuffer> => {
		const binary = atob(text);
		const bytes = new Uint8Array(binary.length);
		for (let at = 0; at < binary.length; at++) {
			bytes[at] = binary.charCodeAt(at);
		}
		return bytes;
	};
	/** Protobuf, as far as the envelopes need: numbers, text, bytes, nesting. */
	const protobuf = (fields: PageFields): Uint8Array<ArrayBuffer> => {
		const out: number[] = [];
		const varint = (value: number) => {
			let rest = value;
			while (rest >= 0x80) {
				out.push((rest % 0x80) + 0x80);
				rest = Math.floor(rest / 0x80);
			}
			out.push(rest);
		};
		for (const [field, value] of fields) {
			if (value === undefined) continue;
			if (typeof value === "number") {
				varint(field * 8);
				varint(value);
				continue;
			}
			const bytes =
				typeof value === "string"
					? utf8(value)
					: Array.isArray(value)
						? protobuf(value)
						: value;
			varint(field * 8 + 2);
			varint(bytes.length);
			for (const byte of bytes) out.push(byte);
		}
		return new Uint8Array(out);
	};
	/** The length-delimited fields of a message; throws when it is cut off. */
	const fieldsOf = (bytes: Uint8Array): Map<number, Uint8Array> => {
		const fields = new Map<number, Uint8Array>();
		let at = 0;
		const varint = () => {
			let value = 0;
			for (let scale = 1; ; scale *= 0x80) {
				const byte = bytes[at++];
				if (byte === undefined) throw new Error("cut off");
				value += (byte & 0x7f) * scale;
				if (byte < 0x80) return value;
			}
		};
		while (at < bytes.length) {
			const tag = varint();
			const type = tag % 8;
			if (type === 0) varint();
			else if (type === 1) at += 8;
			else if (type === 5) at += 4;
			else if (type === 2) {
				const length = varint();
				if (at + length > bytes.length) throw new Error("cut off");
				fields.set(Math.floor(tag / 8), bytes.subarray(at, at + length));
				at += length;
			} else throw new Error("unknown wire type");
		}
		return fields;
	};

	// ─── what the web app left in the page ────────────────────────────────

	const done = <T>(request: IDBRequest<T>): Promise<T> =>
		new Promise((resolve, reject) => {
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});

	const readDatabase = async (name: string): Promise<Stored | null> => {
		const db = await done(indexedDB.open(name));
		try {
			if (!db.objectStoreNames.contains(STORE)) return null;
			const store = db.transaction(STORE, "readonly").objectStore(STORE);
			const [token, expiry, encKey, hmacKey, registrationId, deviceId] =
				await Promise.all(
					[
						"bg_tachyon_auth_token",
						"bg_tachyon_auth_token_expiration_time",
						"g_crypto_msg_enc_key",
						"g_crypto_msg_hmac",
						"bg_tachyon_dest_registration_id",
						"bg_tachyon_auth_device_id",
					].map(async (key) => (await done(store.get(key)))?.value),
				);
			const expiresAtMs = Number(new Date(expiry as Date).getTime());
			if (
				!(token && encKey && hmacKey && registrationId && deviceId) ||
				!Number.isFinite(expiresAtMs)
			) {
				return null;
			}
			return {
				deviceId,
				encKey,
				expiresAtMs,
				hmacKey,
				registrationId,
				token,
			} as Stored;
		} finally {
			db.close();
		}
	};

	/** With several accounts, the one the app renewed last. */
	const readStored = async (): Promise<Stored | null> => {
		if (location.origin !== ORIGIN) return null;
		let newest: Stored | null = null;
		for (const { name } of await indexedDB.databases()) {
			if (!(name && DB_NAME.test(name))) continue;
			const stored = await readDatabase(name);
			if (stored && !(newest && newest.expiresAtMs >= stored.expiresAtMs)) {
				newest = stored;
			}
		}
		return newest;
	};

	const cookie = (name: string): string | undefined =>
		document.cookie
			.split("; ")
			.find((pair) => pair.startsWith(`${name}=`))
			?.slice(name.length + 1);

	const join = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
		const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
		let at = 0;
		for (const part of parts) {
			out.set(part, at);
			at += part.length;
		}
		return out;
	};

	const seal = async (
		keys: Keys,
		plain: Uint8Array<ArrayBuffer>,
	): Promise<Uint8Array> => {
		const iv = crypto.getRandomValues(new Uint8Array(16));
		const cipher = new Uint8Array(
			await crypto.subtle.encrypt(
				{ name: "AES-CTR", counter: iv, length: 128 },
				keys.encKey,
				plain,
			),
		);
		const signed = join(cipher, iv);
		const mac = await crypto.subtle.sign("HMAC", keys.hmacKey, signed);
		return join(signed, new Uint8Array(mac));
	};

	const unseal = async (
		keys: Keys,
		sealed: Uint8Array,
	): Promise<Uint8Array> => {
		if (sealed.length < 48) throw new Error("too short");
		const signed = new Uint8Array(sealed.subarray(0, -32));
		const genuine = await crypto.subtle.verify(
			"HMAC",
			keys.hmacKey,
			new Uint8Array(sealed.subarray(-32)),
			signed,
		);
		if (!genuine) throw new Error("wrong signature");
		return new Uint8Array(
			await crypto.subtle.decrypt(
				{ name: "AES-CTR", counter: signed.slice(-16), length: 128 },
				keys.encKey,
				signed.slice(0, -16),
			),
		);
	};

	/**
	 * Cuts complete elements, at depth 3, out of a JSON text that arrives in
	 * pieces and never needs to end.
	 */
	const elementCutter = () => {
		let text = "";
		let at = 0;
		let depth = 0;
		let start = -1;
		let quoted = false;
		let escaped = false;
		return (piece: string): unknown[] => {
			text += piece;
			const found: unknown[] = [];
			for (; at < text.length; at++) {
				const char = text[at];
				if (quoted) {
					if (escaped) escaped = false;
					else if (char === "\\") escaped = true;
					else if (char === '"') quoted = false;
				} else if (char === '"') quoted = true;
				else if (char === "[") {
					if (++depth === 3) start = at;
				} else if (char === "]" && depth-- === 3) {
					found.push(JSON.parse(text.slice(start, at + 1)));
					start = -1;
				}
			}
			const keep = start < 0 ? at : start;
			text = text.slice(keep);
			at -= keep;
			if (start > 0) start = 0;
			return found;
		};
	};

	const kit: PageKit = {
		cookie,
		elementCutter,
		fieldsOf,
		fromBase64,
		protobuf,
		readStored,
		seal,
		toBase64,
		unseal,
	};
	Object.assign(globalThis, { [Symbol.for("pdpp.google_messages.kit")]: kit });
}
