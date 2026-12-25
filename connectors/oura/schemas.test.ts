// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Schema tests for the Oura connector. Parsing is inline in index.ts (no
 * parsers.ts), so these assert the schema against literal records shaped
 * exactly as the `sleepRecord` / `readinessRecord` / `activityRecord` builders
 * emit them — the authoritative emitted shape.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	activitySchema,
	readinessSchema,
	sleepSchema,
	validateRecord,
} from "./schemas.ts";

// A sleep record exactly as sleepRecord emits it. Float HRV/efficiency are the
// real Oura shape — the schema must NOT require integers here.
const SLEEP_RECORD = {
	record_type: "sleep_session",
	awake_time: 1200,
	daily_sleep_id: "5b2e8d1c-1111-4c1a-9f00-0a1b2c3d4e5f",
	daily_sleep_timestamp: "2024-05-20T00:00:00+00:00",
	id: "8f9d6e1a-3b2c-4d5e-9f8a-1b2c3d4e5f60",
	day: "2024-05-20",
	bedtime_start: "2024-05-20T23:14:05-07:00",
	bedtime_end: "2024-05-21T07:02:11-07:00",
	total_sleep_duration: 26_400,
	rem_sleep_duration: 5400,
	deep_sleep_duration: 4800,
	light_sleep_duration: 16_200,
	efficiency: 91.5,
	latency: 720,
	average_heart_rate: 54.3,
	lowest_heart_rate: 48,
	average_hrv: 62.7,
	temperature_delta: -0.12,
	sleep_score: 78,
	average_breath: 14.2,
	restless_periods: 12,
	time_in_bed: 27_600,
	type: "long_sleep",
	contributors: {
		deep_sleep: 80,
		efficiency: 90,
		latency: 70,
		rem_sleep: 60,
		restfulness: 75,
		timing: 85,
		total_sleep: 88,
	},
};

const READINESS_RECORD = {
	timestamp: "2024-05-20T00:00:00+00:00",
	id: "11112222-3333-4444-5555-666677778888",
	day: "2024-05-20",
	score: 82,
	temperature_deviation: 0.05,
	temperature_trend_deviation: -0.1,
	contributors: {
		activity_balance: 90,
		hrv_balance: 75,
		resting_heart_rate: null,
	},
};

const ACTIVITY_RECORD = {
	timestamp: "2024-05-20T00:00:00+00:00",
	id: "aaaabbbb-cccc-dddd-eeee-ffff00001111",
	day: "2024-05-20",
	score: 88,
	active_calories: 540,
	total_calories: 2710,
	steps: 11_204,
	target_calories: 500,
	equivalent_walking_distance: 8123.4,
	high_activity_time: 900,
	medium_activity_time: 2700,
	low_activity_time: 5400,
	sedentary_time: 32_400,
	resting_time: 21_600,
	inactivity_alerts: 2,
	contributors: {
		meet_daily_targets: 70,
		move_every_hour: 90,
		recovery_time: 80,
		stay_active: 75,
		training_frequency: 60,
		training_volume: 65,
	},
};

test("sleep schema accepts a representative emitted record (float HRV/efficiency)", () => {
	const result = sleepSchema.safeParse(SLEEP_RECORD);
	assert.ok(result.success, JSON.stringify(result.error?.issues));
});

test("sleep schema accepts a record with all optional metrics null", () => {
	const result = sleepSchema.safeParse({
		...SLEEP_RECORD,
		bedtime_start: null,
		bedtime_end: null,
		total_sleep_duration: null,
		rem_sleep_duration: null,
		deep_sleep_duration: null,
		light_sleep_duration: null,
		efficiency: null,
		latency: null,
		average_heart_rate: null,
		lowest_heart_rate: null,
		average_hrv: null,
		temperature_delta: null,
		sleep_score: null,
		average_breath: null,
		restless_periods: null,
		time_in_bed: null,
		type: null,
	});
	assert.ok(result.success, JSON.stringify(result.error?.issues));
});

test("sleep schema accepts an empty contributors map (no matching daily_sleep document)", () => {
	const result = sleepSchema.safeParse({ ...SLEEP_RECORD, contributors: {} });
	assert.ok(result.success, JSON.stringify(result.error?.issues));
});

test("sleep schema rejects a non-numeric contributor value (API map drift)", () => {
	assert.equal(
		sleepSchema.safeParse({
			...SLEEP_RECORD,
			contributors: { deep_sleep: "high" },
		}).success,
		false,
	);
});

test("readiness schema accepts a representative emitted record", () => {
	const result = readinessSchema.safeParse(READINESS_RECORD);
	assert.ok(result.success, JSON.stringify(result.error?.issues));
});

test("readiness schema accepts an empty contributors map", () => {
	const result = readinessSchema.safeParse({
		...READINESS_RECORD,
		contributors: {},
	});
	assert.ok(result.success, JSON.stringify(result.error?.issues));
});

test("activity schema accepts a representative emitted record", () => {
	const result = activitySchema.safeParse(ACTIVITY_RECORD);
	assert.ok(result.success, JSON.stringify(result.error?.issues));
});

test("activity schema accepts a record with all optional metrics null and an empty contributors map", () => {
	const result = activitySchema.safeParse({
		...ACTIVITY_RECORD,
		high_activity_time: null,
		medium_activity_time: null,
		low_activity_time: null,
		sedentary_time: null,
		resting_time: null,
		inactivity_alerts: null,
		contributors: {},
	});
	assert.ok(result.success, JSON.stringify(result.error?.issues));
});

test("activity schema rejects a non-numeric contributor value (API map drift)", () => {
	assert.equal(
		activitySchema.safeParse({
			...ACTIVITY_RECORD,
			contributors: { move_every_hour: "high" },
		}).success,
		false,
	);
});

test("sleep schema preserves a document's offset timestamps and API identifier", () => {
	const id = "ABCD0000-0000-4000-8000-000000000001";
	const bedtime_start = "2025-01-02T23:30:00-07:00";
	const bedtime_end = "2025-01-03T07:10:00-07:00";
	const parsed = sleepSchema.parse({
		...SLEEP_RECORD,
		id,
		bedtime_start,
		bedtime_end,
	});
	assert.deepEqual(
		[parsed.id, parsed.bedtime_start, parsed.bedtime_end],
		[id, bedtime_start, bedtime_end],
	);
});

test("readiness schema preserves new provider contributor keys", () => {
	const contributors = { future_firmware_metric: 81.25, renamed_index: 73 };
	const parsed = readinessSchema.parse({ ...READINESS_RECORD, contributors });
	assert.deepEqual(parsed.contributors, contributors);
});

test("sleep schema rejects a non-UUID id (wrong document captured)", () => {
	assert.equal(
		sleepSchema.safeParse({ ...SLEEP_RECORD, id: "sleep-1" }).success,
		false,
	);
});

test("activity schema rejects a malformed day (datetime where a date is expected)", () => {
	assert.equal(
		activitySchema.safeParse({
			...ACTIVITY_RECORD,
			day: "2024-05-20T00:00:00Z",
		}).success,
		false,
	);
});

test("readiness schema rejects a non-numeric contributor value (API map drift)", () => {
	assert.equal(
		readinessSchema.safeParse({
			...READINESS_RECORD,
			contributors: { activity_balance: "high" },
		}).success,
		false,
	);
});

test("readiness rejects a string summary score at the score field", () => {
	const result = readinessSchema.safeParse({
		...READINESS_RECORD,
		score: "85",
	});
	assert.equal(result.success, false);
	if (!result.success) {
		assert.deepEqual(
			result.error.issues.map((issue) => issue.path),
			[["score"]],
		);
	}
});

test("activity rejects a null contributors container, not an unknown contributor value", () => {
	const result = activitySchema.safeParse({
		...ACTIVITY_RECORD,
		contributors: null,
	});
	assert.equal(result.success, false);
	if (!result.success) {
		assert.deepEqual(
			result.error.issues.map((issue) => issue.path),
			[["contributors"]],
		);
	}
});

test("validateRecord routes by stream and passes unknown streams through", () => {
	assert.equal(validateRecord("sleep", SLEEP_RECORD).ok, true);
	assert.equal(validateRecord("readiness", READINESS_RECORD).ok, true);
	assert.equal(validateRecord("activity", ACTIVITY_RECORD).ok, true);
	assert.equal(validateRecord("heart_rate", { id: "x" }).ok, true);
});

// Invented shape-only record; no provider capture or personal measurements.
const SYNTHETIC_READINESS = {
	timestamp: null,
	id: "00000000-0000-4000-8000-000000000001",
	day: "2030-01-01",
	score: null,
	temperature_deviation: null,
	temperature_trend_deviation: null,
	contributors: {},
};

test("readiness validation rejects a missing nullable field with its path", () => {
	const { score: _omittedScore, ...record } = SYNTHETIC_READINESS;
	assert.equal(validateRecord("readiness", SYNTHETIC_READINESS).ok, true);
	const result = validateRecord("readiness", record);
	assert.equal(result.ok, false);
	if (result.ok) return;
	assert.deepEqual(
		result.issues.map(({ path }) => path),
		["score"],
	);
});

test("readiness validation rejects a contributors array with its path", () => {
	assert.equal(validateRecord("readiness", SYNTHETIC_READINESS).ok, true);
	const result = validateRecord("readiness", {
		...SYNTHETIC_READINESS,
		contributors: [],
	});
	assert.equal(result.ok, false);
	if (result.ok) return;
	assert.deepEqual(
		result.issues.map(({ path }) => path),
		["contributors"],
	);
});

// Non-regression: every pre-existing field on the two touched streams
// (sleep, activity) keeps its exact prior name, type, and nullability — the
// additive fields above must not have displaced any of them.
test("sleep schema: pre-existing fields are unchanged by the additive fields", () => {
	const preExisting = {
		id: "8f9d6e1a-3b2c-4d5e-9f8a-1b2c3d4e5f60",
		day: "2024-05-20",
		bedtime_start: "2024-05-20T23:14:05-07:00",
		bedtime_end: "2024-05-21T07:02:11-07:00",
		total_sleep_duration: 26_400,
		rem_sleep_duration: 5400,
		deep_sleep_duration: 4800,
		light_sleep_duration: 16_200,
		efficiency: 91.5,
		latency: 720,
		average_heart_rate: 54.3,
		lowest_heart_rate: 48,
		average_hrv: 62.7,
		temperature_delta: -0.12,
		sleep_score: 78,
	};
	// The new fields (average_breath, restless_periods, time_in_bed, type,
	// contributors) are required keys on the schema (see collectSleep, which
	// always supplies contributors: {} at minimum), so this checks the
	// pre-existing subset still parses once those are added back, not that it
	// validates alone.
	const result = sleepSchema.safeParse({
		...preExisting,
		average_breath: null,
		restless_periods: null,
		time_in_bed: null,
		type: null,
		contributors: {},
	});
	assert.ok(result.success, JSON.stringify(result.error?.issues));
	assert.equal(
		sleepSchema.safeParse({
			...preExisting,
			average_breath: null,
			restless_periods: null,
			time_in_bed: null,
			type: null,
			contributors: {},
			id: "sleep-1",
		}).success,
		false,
		"id keeps its prior Oura-UUID constraint",
	);
});

test("activity schema: pre-existing fields are unchanged by the additive fields", () => {
	const preExisting = {
		id: "aaaabbbb-cccc-dddd-eeee-ffff00001111",
		day: "2024-05-20",
		score: 88,
		active_calories: 540,
		total_calories: 2710,
		steps: 11_204,
		target_calories: 500,
		equivalent_walking_distance: 8123.4,
	};
	const result = activitySchema.safeParse({
		...preExisting,
		high_activity_time: null,
		medium_activity_time: null,
		low_activity_time: null,
		sedentary_time: null,
		resting_time: null,
		inactivity_alerts: null,
		contributors: {},
	});
	assert.ok(result.success, JSON.stringify(result.error?.issues));
	assert.equal(
		activitySchema.safeParse({
			...preExisting,
			high_activity_time: null,
			medium_activity_time: null,
			low_activity_time: null,
			sedentary_time: null,
			resting_time: null,
			inactivity_alerts: null,
			contributors: {},
			day: "2024-05-20T00:00:00Z",
		}).success,
		false,
		"day keeps its prior YYYY-MM-DD constraint",
	);
});

test("known stream validation rejects a valid record for a different stream", () => {
	assert.equal(validateRecord("readiness", READINESS_RECORD).ok, true);
	assert.equal(validateRecord("sleep", READINESS_RECORD).ok, false);
	assert.equal(validateRecord("activity", READINESS_RECORD).ok, false);
});

test("sleep session types may evolve within the size limit but cannot be blank", () => {
	for (const value of ["new_session_kind", "x".repeat(64)]) {
		assert.equal(
			sleepSchema.safeParse({ ...SLEEP_RECORD, type: value }).success,
			true,
		);
	}
	for (const value of ["", "x".repeat(65)]) {
		assert.equal(
			sleepSchema.safeParse({ ...SLEEP_RECORD, type: value }).success,
			false,
		);
	}
});

test("a saved night, readiness and activity keep every field the connector sends", () => {
	const sent = {
		sleep: SLEEP_RECORD,
		readiness: READINESS_RECORD,
		activity: ACTIVITY_RECORD,
	};
	for (const [stream, record] of Object.entries(sent)) {
		const result = validateRecord(stream, record);
		assert.ok(result.ok, stream);
		assert.deepEqual(result.data, record);
	}
});
