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
const PRODUCT = "b".repeat(40);
const DECLARATION = "sha256:" + "c".repeat(64);

function fixture(t, { before, rows, exit = 2, complete = true, writeReceipt = true, writeRows = true,
  suite = SUITE, baselineSuite = SUITE, extra = {}, run = {}, transport = {}, collects = true }) {
  const root = mkdtempSync(join(tmpdir(), "connector-baseline-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const kits = join(root, "kits"), parts = join(root, "parts");
  const dir = join(parts, "conformance-batch-0", "ical"), summary = join(root, "summary.md");
  const plan = { batches: [["ical"]], connectors: [{
    name: "ical", version: "1.0.0", collects, suite: SUITE, declarationDigest: DECLARATION,
  }],
    problems: { missing: [], shared: [] } };
  mkdirSync(kits);
  mkdirSync(dir, { recursive: true });
  json(join(kits, "plan.json"), plan);
  const baseline = join(root, "baseline.json");
  json(baseline, { format: baselineFormat, sourceRun: "123", suite: baselineSuite, connectors: { ...(before === undefined ? {} : { ical: before }), ...extra } });
  if (writeReceipt) json(join(dir, "receipt.json"), {
    name: "ical", exit, complete, counts: tally(rows),
    receipt: { format: "pdpp-run/1", suite, status: "complete", exit, partial: false, cleanup: true,
      executor: collects ? "collection-and-declarations" : "declaration", product: PRODUCT, built: PRODUCT,
      declarationDigest: DECLARATION, subject: { id: "ical", version: "1.0.0" }, ...run },
    ...transport,
  });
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

for (const [label, run, reason] of [
  ["wrong run exit", { exit: 1 }, "recorded run exit does not match suite exit"],
  ["partial run", { partial: true }, "recorded run is partial"],
  ["missing partial flag", { partial: undefined }, "recorded run is partial"],
  ["incomplete status", { status: "failed" }, "recorded run or cleanup is incomplete"],
  ["unconfirmed cleanup", { cleanup: false }, "recorded run or cleanup is incomplete"],
  ["wrong executor", { executor: "suite" }, "recorded run executor does not match"],
  ["wrong subject name", { subject: { id: "steam", version: "1.0.0" } }, "recorded run subject does not match"],
  ["wrong subject version", { subject: { id: "ical", version: "1.0.1" } }, "recorded run subject does not match"],
  ["wrong declaration digest", { declarationDigest: "sha256:" + "e".repeat(64) }, "recorded run subject does not match"],
  ["wrong suite", { suite: "f".repeat(40) }, "recorded run suite does not match"],
  ["wrong built product", { built: "d".repeat(40) }, "recorded run build does not match"],
  ["legacy incomplete schema", { format: undefined }, "missing or unsupported run receipt"],
]) {
  test(label + " is refused even with a true transport complete flag", (t) => {
    const rows = [record("pass")];
    const { status, text } = fixture(t, { before: rows, rows, run }).run();
    assert.equal(status, 70);
    assert.ok(text.includes("ical: " + reason));
  });
}

test("ordinary connector accepts the actual declaration executor", (t) => {
  const rows = [record("pass")];
  assert.equal(fixture(t, { before: rows, rows, collects: false }).run().status, 0);
});

test("summary classifies a refusal without copying any legacy raw log line", (t) => {
  const rows = [record("pass")];
  const marker = ["private", "line"].join("-");
  const { status, text } = fixture(t, { before: rows, rows, exit: 64,
    transport: { refused: [marker], refusal: { code: marker } },
  }).run();
  assert.equal(status, 70);
  assert.match(text, /suite-intake-refused \(exit 64\)/u);
  assert.ok(!text.includes(marker));
});
