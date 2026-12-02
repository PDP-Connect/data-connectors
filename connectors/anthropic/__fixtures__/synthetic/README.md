# Synthetic Anthropic export fixture

`synthetic-export.zip` is a **synthetic, hand-authored** fixture. It is NOT
derived from a real Claude account export and does NOT satisfy the
cut-anthropic proof gate's real-fixture requirement. That gate was item 2 of
the per-connector proof gate in `docs/migration/connector-cutover/CONTRACTS.md`
("Synthetic unit fixtures are labeled synthetic and do not count."). The file
was removed in commit `660b92fb`; read it with
`git show 660b92fb^:docs/migration/connector-cutover/CONTRACTS.md`.

It exists so `parsers.test.ts` can prove the ZIP-read -> parse pipeline end
to end (via `readZipEntriesFromFile`) without a live account or a real
export archive. Its shape (top-level `conversations.json` array,
`projects/<uuid>.json` per-project files, each project's `docs[]` array) is
modeled on the retired legacy ingest script and its test fixtures, not on a
captured real payload. Both files were deleted in commit `862da2e0`; read them
with `git show 862da2e0^:connectors/anthropic/claude-export-ingest.cjs` and
`git show 862da2e0^:connectors/anthropic/__tests__/claude-export-ingest.test.cjs`.
The export parser that replaced them is `connectors/anthropic/parsers.ts`,
tested by `connectors/anthropic/parsers.test.ts`.

Regenerate it with:

```
node --import tsx connectors/anthropic/__fixtures__/synthetic/build-fixture.ts
```

This archive is not proof from a real export. The current conformance pilot
fixture is a separate schema-drift check and permits labeled synthetic rows at
`connectors/anthropic/fixtures/scrubbed/pilot-real-shape/records/`; it does not
establish the historical cutover gate's live-capture requirement above. If a
reviewed live capture is needed, follow the
[connector authoring guide](../../../../packages/polyfill-connectors/docs/connector-authoring-guide.md#91-capturing-fixtures-from-a-live-run)
and retain scrubbed real-run evidence under a run-specific
`connectors/anthropic/fixtures/scrubbed/<runId>/` path.
