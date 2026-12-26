// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * "Read everything again" while one calendar cannot be read, on the models of
 * the three hosts. Everything here is made up.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	desktop,
	HOSTS,
	type Host,
	server,
} from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	runSyncs,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import { CalendarApiError, type CalendarEvent } from "./api.ts";
import {
	type CalendarClientLike,
	collectGoogleCalendar,
	isCalendarTombstone,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const CALENDARS = ["mine", "shared"];

/** Two calendars with one event each; Google can stop giving the second. */
class Account {
	calendars = [...CALENDARS];
	status: number | undefined;
	/** Its details are of a kind that cannot be stored. */
	badRow = false;
	private readonly client: CalendarClientLike = {
		listCalendars: async () =>
			this.calendars.map((id) => ({
				accessRole: "reader",
				id,
				primary: id === "mine",
				summary:
					this.badRow && id === "shared"
						? (7 as unknown as string)
						: "Made up",
				timeZone: null,
			})),
		listEventsPage: async (id: string) => {
			if (id === "shared" && this.status !== undefined)
				throw new CalendarApiError(this.status, "made up");
			const when = {
				date: null,
				dateTime: "2026-01-05T10:00:00Z",
				timeZone: "UTC",
			};
			return {
				events: [
					{
						attendees: [],
						description: null,
						end: when,
						htmlLink: null,
						id: "event",
						location: null,
						organizer: null,
						originalStartTime: null,
						recurrence: null,
						recurringEventId: null,
						start: when,
						status: "confirmed",
						summary: "Made up",
						updated: null,
					} satisfies CalendarEvent,
				],
				nextPageToken: null,
				nextSyncToken: "next",
			};
		},
	} as unknown as CalendarClientLike;

	readonly collect: SyncPlan["collect"] = (ctx) =>
		collectGoogleCalendar(ctx, {
			clientFactory: () => this.client,
			getAccessToken: async () => ({
				accessToken: "made up",
				expiresAt: Date.now() + 1e6,
			}),
		});

	readonly rows = () => ({
		calendars: CALENDARS,
		events: CALENDARS.map((id) => `${id}/event`),
	});
}

const plan = (host: Host, account: Account) => ({
	collect: account.collect,
	host,
	isTombstone: isCalendarTombstone,
	manifest: MANIFEST,
	streams: ["calendars", "events"],
	validateRecord,
});
const one = (host: Host, account: Account, fullRefresh: boolean) =>
	runOnce(plan(host, account), { positions: {}, gaps: new Map() }, fullRefresh);

for (const host of HOSTS)
	for (const status of [403, 404, 503])
		test(`${host.name}: a full refresh keeps the events of a calendar that Google answers with ${String(status)}`, async () => {
			const account = new Account();
			const { syncs } = await runSyncs({
				...plan(host, account),
				changes: {
					2: () => {
						account.status = status;
					},
					3: () => {
						account.status = undefined;
					},
				},
				fullRefresh: [2],
				maxSyncs: 4,
				rows: account.rows,
			});
			for (const { stored } of syncs)
				assert.deepEqual(stored, { calendars: 2, events: 2 });
		});

test("the desktop app is told which list did not come whole, and only then", async () => {
	const account = new Account();
	const whole = desktop.decide(await one(desktop, account, true));
	assert.deepEqual(whole.replaced, ["calendars", "events"]);
	account.status = 403;
	assert.deepEqual(desktop.decide(await one(desktop, account, true)).replaced, [
		"calendars",
	]);
	account.status = undefined;
	account.badRow = true;
	assert.deepEqual(desktop.decide(await one(desktop, account, true)).replaced, [
		"events",
	]);
});

test("the server still saves the place beside a calendar that Google refuses", async () => {
	const account = new Account();
	account.status = 403;
	const run = await one(server, account, true);
	assert.deepEqual(
		run.messages.filter((message) => message.type === "SKIP_RESULT"),
		[],
	);
	assert.ok(server.decide(run).positions.includes("events"));
});

test("full refresh replays known calendar and still emits the removed calendar tombstone", async () => {
	const account=new Account();
	const kept={positions:{} as Record<string,unknown>,gaps:new Map()};
	const first=await runOnce(plan(server,account),kept,false);
	for(const message of first.messages) if(message.type==="STATE") kept.positions[message.stream]=message.cursor;
	const quiet=await runOnce(plan(server,account),kept,false);
	assert.equal(quiet.messages.filter(m=>m.type==="RECORD"&&m.stream==="calendars").length,0);
	account.calendars=["mine"];
	const full=await runOnce(plan(server,account),kept,true);
	const calendars=full.messages.flatMap(m=>m.type==="RECORD"&&m.stream==="calendars"?[[m.data.id,m.op==="delete"||!!m.data.deleted]]:[]);
	assert.deepEqual(calendars,[["mine",false],["shared",true]]);
});
