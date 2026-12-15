// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Keeps what a sign-in typed (a password, a one-time code) out of the errors
 * it throws.
 *
 * Playwright quotes the typed value in a failed action's error: in the
 * "Call log:" (`fill("...")`, `<input value="...">`), in the element list of a
 * strict mode violation, and in `Unknown key: "..."`. The same text is in
 * `stack` and in Playwright's own `log` property. The error is cleaned as it
 * leaves the sign-in, so every later reader (DONE, the run log, a wrapped
 * `cause`) gets clean text.
 */

const ELEMENT_LIST_OR_KEY =
	/(?<=resolved to \d+ elements|Unknown key):[\s\S]*$/u;
const CALL_LOG = /\s*Call log:([\s\S]*)$/iu;
const TYPING_LINE = /\b(?:fill|type|press|pressSequentially|insertText)\("/u;
const FORM_FIELD = /<(?:input|textarea|select)\b|\bvalue=/iu;

/**
 * The call log lines kept, because stop rules read them and neither quotes a
 * typed value: which element was waited for (USAA), and what covered a button,
 * such as a captcha (ChatGPT, Reddit).
 */
function isSafeLogLine(line: string): boolean {
	return (
		/^\s*- waiting for (?!element )/u.test(line) ||
		(/ intercepts pointer events$/u.test(line) && !FORM_FIELD.test(line))
	);
}

export function withoutTypedValues(text: string): string {
	return text
		.replace(ELEMENT_LIST_OR_KEY, "")
		.replace(CALL_LOG, (_match, log: string) => {
			// Text on the header's own line means whitespace was collapsed, so a
			// kept "line" could run on into the typed value.
			const [header, ...lines] = log.split(/\r?\n/u);
			if (header?.trim() !== "") {
				return "";
			}
			const typing = lines.findIndex((line) => TYPING_LINE.test(line));
			const kept = new Set(
				(typing === -1 ? lines : lines.slice(0, typing)).filter(isSafeLogLine),
			);
			return kept.size === 0 ? "" : ["\nCall log:", ...kept].join("\n");
		});
}

/** Clean an error and its causes in place, so its class and identity survive. */
function cleanError(thrown: unknown, seen = new Set<unknown>()): unknown {
	if (typeof thrown === "string") {
		return withoutTypedValues(thrown);
	}
	if (!(thrown instanceof Error) || seen.has(thrown)) {
		return thrown;
	}
	seen.add(thrown);
	const stack = thrown.stack;
	thrown.message = withoutTypedValues(thrown.message);
	if (stack !== undefined) {
		const frames = stack.match(/(?:\n\s+at [^\n]*)+$/u)?.[0] ?? "";
		thrown.stack = `${thrown.name}: ${thrown.message}${frames}`;
	}
	if ("log" in thrown) {
		thrown.log = [];
	}
	if (thrown.cause !== undefined) {
		thrown.cause = cleanError(thrown.cause, seen);
	}
	return thrown;
}

/** Wrap a function that types a secret so nothing it throws can quote it. */
export function hideTypedValues<Args extends unknown[], Result>(
	signIn: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result> {
	return async (...args) => {
		try {
			return await signIn(...args);
		} catch (error) {
			throw cleanError(error);
		}
	};
}
