// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A clock that does not wait. A timer runs as soon as nothing else is left to
 * do, and the time that it would have taken is added to Date and performance.
 * The connector's own time limits therefore end a sync where they would.
 */

const START = Date.parse("2026-12-28T12:00:00.000Z");
const RealDate = globalThis.Date;
const real = {
	setTimeout: globalThis.setTimeout,
	setImmediate: globalThis.setImmediate,
	performanceNow: performance.now.bind(performance),
};
let now = START;
let pausedMs = 0;
let latencyMs = 0;
let timers = [];
let nextId = 1;
let running = false;

class Timer {
	constructor(at, run, latency) {
		Object.assign(this, { id: nextId++, at, run, latency });
	}
	ref() {
		return this;
	}
	unref() {
		return this;
	}
	hasRef() {
		return true;
	}
	[Symbol.toPrimitive]() {
		return this.id;
	}
}

const idle = () => new Promise((done) => real.setImmediate(done));

async function pump() {
	if (running) return;
	running = true;
	while (timers.length > 0) {
		// Everything that needs no time goes first.
		await idle();
		await idle();
		if (timers.length === 0) break;
		let first = timers[0];
		for (const timer of timers)
			if (timer.at < first.at || (timer.at === first.at && timer.id < first.id))
				first = timer;
		timers = timers.filter((timer) => timer !== first);
		if (first.at > now) {
			if (first.latency) latencyMs += first.at - now;
			else pausedMs += first.at - now;
			now = first.at;
		}
		first.run();
	}
	running = false;
}

function add(run, ms, latency = false) {
	const timer = new Timer(now + Math.max(0, Number(ms) || 0), run, latency);
	timers.push(timer);
	void pump();
	return timer;
}

const setTimeoutNow = (run, ms, ...args) => add(() => run(...args), ms);
setTimeoutNow[Symbol.for("nodejs.util.promisify.custom")] = (ms, value) =>
	new Promise((done) => add(() => done(value), ms));
const clearTimeoutNow = (timer) => {
	timers = timers.filter((t) => t !== timer && t.id !== timer);
};

class ClockDate extends RealDate {
	constructor(...args) {
		if (args.length === 0) super(now);
		else super(...args);
	}
	static now() {
		return now;
	}
}

export const clock = {
	/** Again after each import, because a test file may bring its own timers. */
	install() {
		globalThis.Date = ClockDate;
		globalThis.setTimeout = setTimeoutNow;
		globalThis.clearTimeout = clearTimeoutNow;
		performance.now = () => now - START;
	},
	now: () => now,
	pausedMs: () => pausedMs,
	latencyMs: () => latencyMs,
	/** The time a service takes to answer. */
	latency: (ms) => new Promise((done) => add(done, ms, true)),
	/** A pause of the connector that a test would have to skip. */
	pause: (ms) => new Promise((done) => add(done, ms)),
	/** Moves to the next sync. */
	advance(ms) {
		now += ms;
	},
	realNow: real.performanceNow,
};
