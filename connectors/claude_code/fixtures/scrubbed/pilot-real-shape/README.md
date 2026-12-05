# Synthetic schema-drift fixtures

Every row is synthetic, with the real record field formats. The provenance file
labels this set `synthetic`; it contains no account data or live-run evidence.
There is one record file for each of the eleven manifest streams. The shared
pilot-fixture helper validates every row and checks that exact inventory.

These are the existing synthetic rows formerly under `__fixtures__/synthetic/`,
moved without changing their contents to the canonical path required by
[AUTHORING.md](../../../../../AUTHORING.md) and the
[connector checklist](../../../../../packages/polyfill-connectors/CONNECTOR-CHECKLIST.md).
The previous location followed a stale comment requiring a real capture at this
path, contrary to those rules and the connector initializer. Shape fixtures
prove schema compatibility; replay claims and live-account runs provide their
own evidence.
