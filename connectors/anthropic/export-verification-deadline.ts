// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export interface ExportVerificationClock {
	now: () => number;
	schedule: (alarm: () => void, waitMs: number) => () => void;
}

const monotonicClock: ExportVerificationClock = {
	now: () => performance.now(),
	schedule(alarm, waitMs) {
		const timer = setTimeout(alarm, waitMs);
		return () => clearTimeout(timer);
	},
};

export function createExportVerificationDeadline(
	budgetMs: number,
	clock: ExportVerificationClock = monotonicClock,
) {
	const deadline = clock.now() + budgetMs;
	const remaining = () => deadline - clock.now();
	const expired = () =>
		new Error("Claude export verification deadline expired");
	return {
		async wait<T>(
			start: (remainingMs: number) => Promise<T>,
			signal?: AbortSignal,
		): Promise<T> {
			const left = remaining();
			if (left <= 0 || signal?.aborted) throw expired();
			let clear: (() => void) | undefined;
			let stop: (() => void) | undefined;
			const timeout = new Promise<never>((_, reject) => {
				stop = () => reject(expired());
				clear = clock.schedule(stop, Math.ceil(left));
				signal?.addEventListener("abort", stop, { once: true });
			});
			try {
				const value = await Promise.race([
					timeout,
					Promise.resolve().then(() => {
						const available = remaining();
						if (available <= 0 || signal?.aborted) throw expired();
						return start(Math.ceil(available));
					}),
				]);
				if (remaining() <= 0) throw expired();
				return value;
			} finally {
				clear?.();
				if (stop) signal?.removeEventListener("abort", stop);
			}
		},
	};
}
