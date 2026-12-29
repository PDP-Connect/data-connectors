# Host model

A connector's own tests look at what it sends. This looks at what is left after the host has decided what to keep. It runs a connector's real collect function several times against a made-up source that may change between syncs, keeps only what the host would keep, and compares the stored rows with the source.

## Use it

Put `host-syncs.test.ts` beside the connector and pass the fake source its tests already have:

```ts
for (const host of HOSTS)
	test(`a long history, ${host.name}`, async () => {
		assertSyncs(
			await runSyncs({
				host,
				manifest,
				streams: ["activities"],
				validateRecord,
				collect: (ctx) => collectExample(ctx, fakeSource),
				rows: () => ({ activities: fakeSource.ids() }), // the truth, now
				changes: { 2: () => fakeSource.add("late") }, // before sync 2
				work: { used: () => fakeSource.requests, perSync: 100 },
			}),
		);
	});
```

Make the source longer than one sync reads. Change it between syncs: a new row, a row dated before the last sync, a deletion, one failed page. `../../readwise/host-syncs.test.ts` is the shortest full example. Pass `isTombstone`, `recordKeyFields` and `timeRangeFieldFor` if the connector's `runConnector()` call or its streams' time ranges need them.

| Check | What went wrong |
|---|---|
| `false_complete` | the host shows the stream as complete, but a source row is not stored |
| `stuck` | rows are missing, or the stream is never complete, and syncs get no further |
| `lost` | a row is missing and the host believes there is nothing left to read |
| `invented` | a stored row the source never had, or one row under two keys |
| `wrongly_deleted` | a stored row went away while the source still has it |
| `deletion_ignored` | the source deleted the row and it is still stored (only with `reportsDeletions`) |
| `too_much_work` | one sync used more than `work.perSync` |

A fault that exists today is marked, with the reason: `assertSyncs(report, [{ check, stream, why }])`. The test fails when a marked fault stops happening, so a repair removes its mark.

## A stream that was left out

A person may switch off any kind of data of a source. The server then does not ask for it, stores nothing sent about it, still saves its position, and takes a count of a kept stream under it. `leftOut` on a plan does the same, and `turnedOnAt` asks for everything again from that sync, so that older rows must arrive. `assertLeftOut` in `left-out.ts` tries each stream alone and all but each one:

```ts
test("each kind of data left out", () =>
	assertLeftOut(() => planWithANewFakeSource()));
```

## The three hosts

`hosts.ts` has one `decide` function per host.

| | Server | Desktop app | Phone |
|---|---|---|---|
| A stream or the sync fails | rows stay; after a reported stream failure the other streams keep their positions, but only if the sync ends as that failure | nothing of the sync is stored, for any stream | rows stay |
| Position sent beside a notice | dropped, unless the notice has a valid `continuation` | always dropped | dropped, unless the reason ends in `_deferred` and the notice asks for a retry |
| A sync with no saved position | the connector is told `full_refresh` | told `incremental` | told nothing |
| Full refresh | only adds; the saved position is still given | replaces every stream without a notice; no position given | replaces a full-inventory stream only when the whole list is proven read; no position given |
| Deletions | applied; one with `replaced_by` only when all of those rows are stored | applied | never arrive |
| `DETAIL_GAP` | remembered and handed back; unknown reasons fail the sync | forgotten, position kept; a permanent one fails the sync | forgotten, position dropped |

On the server, an entry that is missing without a `DETAIL_GAP` holds back the position of every list above it, up to the top. No connector has more than two levels of lists today.

## When a host changes

The phone's rule is this repository's own code and is imported. The server's lives in [data-connect](https://github.com/PDP-Connect/data-connect): its commit decision, and the file it takes a name from, are copied unchanged into `data-connect/`, the rest is rewritten here from the lines named in `originals.json`. The Host rules workflow compares it with data-connect's `main` every day. When it fails, read the change, edit that host's function, then run:

```sh
node connectors/_conformance/host-model/check-originals.mjs <data-connect checkout> --accept
```

Since 0.20.0 the desktop app syncs through the server only. Its former rules stay in `hosts.ts` for copies that were not updated, and are no longer compared: their code is gone from `main`. It was last read at `a48f4cd511`, in `src-tauri/src/commands/pdpp_installed_connector.rs`, `pdpp_collection_state.rs` and `pdpp_connector.rs`.

`runtime-parity.test.ts` compares the runner with the real connector runtime.

## What it cannot see

- Changed content: it compares record keys, not fields.
- What the fake source does not do. A source that never reorders or fails proves nothing about reordering or failures.
- A host refusing a record or a message, other than a `DETAIL_GAP`: scope, field and time-range checks are not modelled.
- The server's full judgment of "complete". The model asks for the least the server needs.
- The server waiting with a remembered gap, or giving up on it. The model hands every open gap to every sync.
- Vana's desktop app, a fourth host with rules of its own. "Desktop app" here is DataConnect's before 0.20.0.
- The local collector, which has a rule of its own (Codex, Claude Code, iMessage and others).
- `ctx.itemNotRead`, until the connector runtime has it. The model passes on the runtime's own function.
- Sign-in, real pages, timeouts, two syncs at once, and gaps a connector asks for page by page.
