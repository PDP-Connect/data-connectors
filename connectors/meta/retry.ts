// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Tries of one read, the first included. */
const READ_ATTEMPTS = 3;
/** Instagram may ask for a longer wait; the read then fails for this run. */
const MAX_RETRY_WAIT_MS = 60_000;

/** `status` 0 means that no response arrived. */
export interface PageRead {
	retryAfter?: string | null;
	status: number;
}

/** How long to wait before the next try, or null when there must be none. */
function retryWaitMs(read: PageRead, attempt: number): number | null {
	const temporary =
		read.status === 0 || read.status === 429 || read.status >= 500;
	if (!temporary || attempt >= READ_ATTEMPTS) return null;
	const told = read.retryAfter?.trim();
	if (!told) return 1000 * 2 ** (attempt - 1);
	const ms = /^\d+$/.test(told)
		? Number(told) * 1000
		: Date.parse(told) - Date.now();
	if (Number.isNaN(ms)) return 1000 * 2 ** (attempt - 1);
	return ms <= MAX_RETRY_WAIT_MS ? Math.max(0, ms) : null;
}

/** Repeat a read that a dropped connection, a rate limit or a server error
 *  stopped. `rejected` tells that the answer is about the sign-in: such a read
 *  is never repeated. */
export async function readWithRetry<R extends PageRead>(
	read: () => Promise<R>,
	delay: (ms: number) => Promise<void>,
	rejected: (result: R) => boolean = () => false,
): Promise<R> {
	for (let attempt = 1; ; attempt += 1) {
		const result = await read();
		const waitMs = rejected(result) ? null : retryWaitMs(result, attempt);
		if (waitMs === null) return result;
		await delay(waitMs);
	}
}
