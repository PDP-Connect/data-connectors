// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { baselineFormat, connectorOutputs, recordBaseline } from "./connector-baseline.mjs";
import { result, tally } from "./measure-kits.mjs";

const record = (verdict, role = "source-declaration", id = "4.6-3") => ({ id, role, verdict });
const json = (path, value) => writeFileSync(path, JSON.stringify(value));

const SUITE = "a".repeat(40);

function fixture(t, { before, rows, exit = 2, complete = true, writeReceipt = true, writeRows = true, suite = SUITE, baselineSuite = SUITE, extra = {} }) {
  const root = mkdtempSync(join(tmpdir(), "connector-baseline-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const kits = join(root, "kits"), parts = join(root, "parts");
  const dir = join(parts, "conformance-batch-0", "ical"), summary = join(root, "summary.md");
  const plan = { batches: [["ical"]], connectors: [{ name: "ical", version: "1.0.0", collects: true }],
    problems: { missing: [], shared: [] } };
  mkdirSync(kits);
  mkdirSync(dir, { recursive: true });
  json(join(kits, "plan.json"), plan);
  const baseline = join(root, "baseline.json");
  json(baseline, { format: baselineFormat, sourceRun: "123", suite: baselineSuite, connectors: { ...(before === undefined ? {} : { ical: before }), ...extra } });
  if (writeReceipt) json(join(dir, "receipt.json"), { name: "ical", exit, complete, counts: tally(rows), receipt: { suite } });
  if (writeRows) json(join(dir, "records.json"), { rows });
  return { plan, root, parts, run: () => {
    const previous = process.env.GITHUB_STEP_SUMMARY;
    process.env.GITHUB_STEP_SUMMARY = summary;
    try {
      const status = result([kits, parts, baseline]);
      return { status, text: readFileSync(summary, "utf8") };
    } finally {
      if (previous === undefined) delete process.env.GITHUB_STEP_SUMMARY;
      else process.env.GITHUB_STEP_SUMMARY = previous;
    }
  } };
}

for (const verdict of ["not-run", "not-applicable", "fail"]) {
  test("lost pass is red when now " + verdict, (t) => {
    const { status, text } = fixture(t, { before: [record("pass")], rows: [record(verdict)] }).run();
    assert.equal(status, 1);
    assert.match(text, /ical \/ source-declaration \/ 4\.6-3: pass -> /u);
  });
}

test("missing old pass does not disappear and coincident IDs across roles do not match", (t) => {
  const { status, text } = fixture(t, { before: [record("pass")], rows: [record("pass", "declaration-publisher")] }).run();
  assert.equal(status, 1);
  assert.match(text, /source-declaration \/ 4\.6-3: pass -> missing/u);
});

test("new fail is red even if a different role has a known fail", (t) => {
  const before = [record("fail")];
  const rows = [...before, record("fail", "declaration-publisher")];
  const { status, text } = fixture(t, { before, rows, exit: 1 }).run();
  assert.equal(status, 1);
  assert.match(text, /declaration-publisher \/ 4\.6-3: neither pass nor fail -> fail/u);
});

test("new connector without baseline is red", (t) => {
  const { status, text } = fixture(t, { rows: [record("pass")] }).run();
  assert.equal(status, 70);
  assert.match(text, /ical: no committed baseline row/u);
});

for (const [reason, options] of [
  ["missing receipt", { writeReceipt: false }],
  ["missing records", { writeRows: false }],
  ["incomplete receipt", { complete: false }],
  ["unexpected suite exit 64", { exit: 64 }],
]) {
  test(reason + " is red even with an otherwise identical baseline", (t) => {
    const rows = [record("not-run")];
    const out = fixture(t, { before: rows, rows, ...options }).run();
    assert.equal(out.status, 70);
    assert.ok(out.text.includes("ical: " + reason));
  });
}

test("gain is reported and unchanged not-run stays green on exit 2", (t) => {
  const before = [];
  const rows = [record("pass"), record("not-run", "declaration-publisher")];
  const { status, text } = fixture(t, { before, rows }).run();
  assert.equal(status, 0);
  assert.match(text, /### Gains[\s\S]*neither pass nor fail -> pass/u);
});

test("known fail is visible and green on suite exit 1", (t) => {
  const before = [record("fail")];
  const { status, text } = fixture(t, { before, rows: before, exit: 1 }).run();
  assert.equal(status, 0);
  assert.match(text, /### Known failures[\s\S]*ical \/ source-declaration \/ 4\.6-3/u);
});

test("maintainer records only complete evidence and never overwrites a baseline", (t) => {
  const rows = [record("pass"), record("fail", "declaration-publisher")];
  const { plan, parts, root } = fixture(t, { before: rows, rows, exit: 1 });
  const path = join(root, "new.json");
  const outputs = connectorOutputs(plan, parts);
  recordBaseline(outputs, path, "50726443581");
  const written = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(written.sourceRun, "50726443581");
  assert.deepEqual(written.connectors.ical, [rows[1], rows[0]]);
  assert.throws(() => recordBaseline(outputs, path, "123"), { code: "EEXIST" });
  const missing = join(root, "not-created.json");
  assert.throws(() => recordBaseline(connectorOutputs(plan, missing), missing, "123"), /missing receipt/u);
  assert.throws(() => readFileSync(missing), { code: "ENOENT" });
});

test("a baseline connector that is no longer measured is red", (t) => {
  const { status, text } = fixture(t, { before: [record("pass")], rows: [record("pass")], extra: { steam: [record("pass")] } }).run();
  assert.notEqual(status, 0);
  assert.match(text, /steam: in the baseline but not measured/u);
});

test("a baseline from another suite revision is refused", (t) => {
  const { status, text } = fixture(t, { before: [record("pass")], rows: [record("pass")], baselineSuite: "b".repeat(40) }).run();
  assert.notEqual(status, 0);
  assert.match(text, /record a new baseline with the pin change/u);
});
