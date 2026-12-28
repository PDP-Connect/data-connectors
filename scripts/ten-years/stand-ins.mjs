// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Small stand-ins for packages this repository installs from the registry.
 * hooks.mjs uses one only when the real package is not installed. They do what
 * an import without faults needs, and no more.
 */

import { createHash } from "node:crypto";
import { z } from "zod";

const absent = (name) =>
	function notInstalled() {
		throw new Error(`TEN_YEARS_NEEDS_PACKAGE ${name}`);
	};

// @pdpp/connector-protocol
export const HOST_BLOB_MAX_BYTES = 64 * 1024 * 1024;
export const isMainModule = () => false;
export const resourceSet = (scope) =>
	scope?.resources?.length ? new Set(scope.resources.map(String)) : null;
export const stringifyForJsonl = (value) => JSON.stringify(value);
export const emitToStdout = absent("@pdpp/connector-protocol");
export const requireCredentialsOrAsk = absent("@pdpp/connector-protocol");
export const validateHostBlobMessage = () => undefined;
export const resolveAuth = absent("@pdpp/connector-protocol/auth");
export const validateRuntimeContinuationFact = (fact) => {
	if (typeof fact !== "object" || fact === null || Array.isArray(fact))
		throw new Error("invalid continuation");
};

// @pdpp/connector-protocol/safe-text-preview
export const PDPP_PREVIEW_MAX_CHARS = 500;
const forbidden = (code) =>
	(code < 32 && code !== 9 && code !== 10 && code !== 13) ||
	(code >= 127 && code < 160);
const hasForbidden = (text) => {
	for (let i = 0; i < text.length; i++)
		if (forbidden(text.charCodeAt(i))) return true;
	return false;
};
export const stripForbiddenControlChars = (text) =>
	hasForbidden(text)
		? [...text].filter((c) => !forbidden(c.charCodeAt(0))).join("")
		: text;
export const safeTextPreview = (value, max = PDPP_PREVIEW_MAX_CHARS) => {
	if (value === null || value === undefined)
		return { kind: "empty", preview: null, reason: null };
	const text = String(value);
	if (hasForbidden(text))
		return { kind: "binary", preview: null, reason: "control_characters" };
	return { kind: "text", preview: text.slice(0, max), reason: null };
};

// @pdpp/connector-protocol/pdpp-safe-text
export const pdppSafeText = z
	.string()
	.refine((text) => !hasForbidden(text), "control characters");
export const nullablePdppSafeText = pdppSafeText.nullable();

// @pdpp/connector-protocol/http-retry
export class RetryExhaustedError extends Error {
	constructor(message, originalCause) {
		super(message);
		this.name = "RetryExhaustedError";
		this.originalCause = originalCause;
	}
}
export class TerminalHttpStatusError extends Error {
	constructor(status, response) {
		super(`terminal http status ${status}`);
		this.name = "TerminalHttpStatusError";
		this.status = status;
		this.response = response;
	}
}
export const redactTransportDetail = (detail) => String(detail);
export const parseRetryAfterMs = (value) => {
	if (value === null || value === undefined || value === "") return null;
	const seconds = Number(value);
	return Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : null;
};
export const retryAfterMsFromHeaders = (headers) =>
	parseRetryAfterMs(headers?.["retry-after"]);
export async function retryHttp(options) {
	const {
		request,
		beforeAttempt,
		onRetry,
		shouldAbort,
		maxAttempts = 4,
		baseDelayMs = 1000,
		maxDelayMs = 60_000,
		maxRetryAfterMs = 300_000,
		random = Math.random,
		retryBudget,
		sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
	} = options;
	for (let attempt = 1; ; attempt++) {
		await beforeAttempt?.();
		let response;
		let cause;
		try {
			response = await request();
			if (shouldAbort?.(response))
				throw new TerminalHttpStatusError(response.status, response);
			const { status } = response;
			if (status !== 429 && status !== 408 && status < 500) return response;
			cause = response;
		} catch (error) {
			if (error instanceof TerminalHttpStatusError) throw error;
			cause = error;
		}
		if (attempt >= maxAttempts || retryBudget?.consume?.() === false)
			throw new RetryExhaustedError("retries exhausted", cause);
		const asked = retryAfterMsFromHeaders(response?.headers);
		const delayMs =
			asked === null
				? Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1)) *
					(0.5 + random() / 2)
				: Math.min(asked, maxRetryAfterMs);
		await onRetry?.({ attempt, delayMs, response });
		await sleep(delayMs);
	}
}

// p-retry
export class AbortError extends Error {}
export async function pRetry(task, { retries = 10, onFailedAttempt } = {}) {
	for (let attempt = 1; ; attempt++) {
		try {
			return await task(attempt);
		} catch (error) {
			if (error instanceof AbortError || attempt > retries) throw error;
			await onFailedAttempt?.(error);
			await new Promise((done) =>
				setTimeout(done, Math.min(60_000, 1000 * 2 ** (attempt - 1))),
			);
		}
	}
}

// p-queue
export class PQueue {
	#waiting = [];
	#concurrency;
	pending = 0;
	constructor({ concurrency = Number.POSITIVE_INFINITY } = {}) {
		this.#concurrency = concurrency;
	}
	get size() {
		return this.#waiting.length;
	}
	get concurrency() {
		return this.#concurrency;
	}
	set concurrency(value) {
		this.#concurrency = value;
		this.#next();
	}
	clear() {
		this.#waiting = [];
	}
	add(task) {
		return new Promise((resolve, reject) => {
			this.#waiting.push({ task, resolve, reject });
			this.#next();
		});
	}
	#next() {
		while (this.pending < this.#concurrency && this.#waiting.length > 0) {
			const { task, resolve, reject } = this.#waiting.shift();
			this.pending++;
			Promise.resolve()
				.then(task)
				.then(resolve, reject)
				.finally(() => {
					this.pending--;
					this.#next();
				});
		}
	}
}

// @pdpp/collector-runtime
const sorted = (value) =>
	Array.isArray(value)
		? value.map(sorted)
		: value && typeof value === "object"
			? Object.fromEntries(
					Object.keys(value)
						.sort()
						.map((key) => [key, sorted(value[key])]),
				)
			: value;
export const canonicalJson = (value) => JSON.stringify(sorted(value));

export const hashCanonicalJson = (value) =>
	createHash("sha256").update(canonicalJson(value)).digest("hex");
export const captureBlobArtifact = absent("@pdpp/collector-runtime");
export const LocalDeviceBlobSpool = absent("@pdpp/collector-runtime");
export const LocalDeviceOutbox = absent("@pdpp/collector-runtime");
export const LocalDeviceClient = absent("@pdpp/collector-runtime");
export const LocalDeviceQueue = absent("@pdpp/collector-runtime");
export const buildLocalDeviceRecordEnvelope = absent("@pdpp/collector-runtime");
export const buildLocalDeviceIngestBatchRequest = absent(
	"@pdpp/collector-runtime",
);
export const buildAgentVersion = absent("@pdpp/collector-runtime");
export const runCollectorConnector = absent("@pdpp/collector-runtime");

export const parseHTML = absent("linkedom");
export const TokenType = {};
export const JSONParser = class {
	constructor() {
		absent("@streamparser/json")();
	}
};
export const SaxesParser = class {
	constructor() {
		absent("saxes")();
	}
};
export const ImapFlow = class {};
export const chromium = {};
export default undefined;
