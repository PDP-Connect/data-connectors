# The first import of ten years

`run.mjs` gives a connector ten years of a heavy user's invented data and runs syncs, each from the place that the last one saved, until the connector says that it is at the end. It then compares what is stored with what was made. It uses the invented service in the connector's own `random-syncs.test.ts` and changes no connector and no test.

```sh
node scripts/ten-years/run.mjs groupme                 # one connector, as JSON
node scripts/ten-years/run.mjs --all                   # all of them, as a table
node scripts/ten-years/run.mjs --all github groupme    # some of them, as a table
node scripts/ten-years/run.mjs github --scale 3 --stop-hours 4
```

It needs Node 24 (it loads the TypeScript itself) and the packages of `packages/polyfill-connectors`. A package that is not installed is replaced by a small stand-in (`stand-ins.mjs`), and the JSON result names each one used under `standIns`. To look for packages in one more folder, set `TEN_YEARS_NODE_MODULES`.

## What the numbers mean

- **A sync's length** is not waited out. `clock.mjs` runs a timer as soon as nothing else is left to do and adds its time to `Date`, so the connector's own pauses and time limits count in full. Each answer of a service is taken to need 0.3 seconds. `realMs` is what the sync took on this computer.
- **The host** is the server of `connectors/_conformance/host-model`. A first sync without a saved place is a full refresh, as when the owner starts it. `--scheduled` starts it as the schedule does.
- **`--stop-hours 4`** ends a sync at that length, as a host does: what was sent stays, and no place is saved. Do not use it for the connectors that read a file or do much real work in one sync (WhatsApp, Apple Health, Strava, Codex, Readwise, USAA): the clock does not see that work and ends the sync at once.
- **`largestPlace`** is the largest saved place of one list, in the bytes that the server is sent, with the three parts that fill it most. A place above 50 MB counts as refused, as on the DataConnect server: it is not saved, the next sync starts from the one before, and the list stands under `refusedPlaces`.
- **Memory** is the highest resident size, with the size before the first sync beside it. It includes the invented data and one digest for each stored record.
- **`completeTooEarly`** is the first sync after which the host model shows every list as complete while records are missing. The model asks for less than the real server does (see its README).

## Before you call it a fault

An invented service can be wrong at this size where it was right for ten rows. These were mistakes here, not in a connector: a search that ignored its date range and GitHub's limit of 1000 results; ids that were alike in their first 16 digits; one start time for all syncs, where each real sync is a process of its own; and a missing time limit that `collect()` passes on. `sources.mjs` says what it changes in each test's service, and why.

A source is added to `sources.mjs`: `make()` returns the lists, the ids that must arrive, and a `collect` that calls the connector with its own page budgets and pauses.
