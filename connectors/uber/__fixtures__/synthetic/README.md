# SYNTHETIC fixtures — not a live capture

`trips.jsonl` and `receipts.jsonl` in this directory are hand-authored
synthetic-but-shape-real records, not derived from a real Uber account
capture. These rows establish no live-account result.

They exist only to lock the connector's emitted-record shape against
schema drift (see `connectors/uber/synthetic-fixture.test.ts`). They do
not satisfy the connector cutover proof gate's "parser tests over real
captures independent of the implementation" requirement — that
requires separately reviewed live-run evidence. The current conformance pilot
fixture is a schema-drift check and permits labeled synthetic rows at
`connectors/uber/fixtures/scrubbed/pilot-real-shape/records/`; that check must
not be described as live-capture proof.

JSONL has no comment syntax, so the SYNTHETIC label lives here rather
than inline in the `.jsonl` files themselves.
