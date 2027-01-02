// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Patchright's refusal of a call form. It comes before anything runs in the page. */
const REFUSED_CALL_FORM = "Too many arguments. If you need to pass more than 1";

/**
 * Options that keep `waitForFunction` in the page's own world. That was its
 * only world before Patchright 1.66, so older drivers need no such option.
 */
export const IN_MAIN_WORLD = { isolatedContext: false } as const;

/**
 * Run a script in the page's own JavaScript world, where the site's own
 * globals and objects live. Patchright runs `evaluate` in an isolated world
 * by default: same document and cookies, none of the site's objects.
 *
 * Patchright took this choice as a fourth argument before 1.66 and
 * takes it in the options since then, where it refuses a fourth argument. The
 * host supplies the browser driver, so a connector can meet either. The older
 * form goes first, because an older driver ignores the option in silence and
 * would read the wrong world. Hosts with a single world ignore both.
 */
export async function evaluateInMainWorld<Result, Arg = undefined>(
	page: { evaluate: (...args: never[]) => unknown },
	script: string | ((arg: Arg) => Result | Promise<Result>),
	arg?: Arg,
): Promise<Result> {
	try {
		return await Reflect.apply(page.evaluate, page, [
			script,
			arg,
			undefined,
			false,
		]);
	} catch (error) {
		if (
			!(error instanceof Error && error.message.startsWith(REFUSED_CALL_FORM))
		)
			throw error;
		return await Reflect.apply(page.evaluate, page, [
			script,
			arg,
			IN_MAIN_WORLD,
		]);
	}
}
