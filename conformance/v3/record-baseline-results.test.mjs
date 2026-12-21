// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { captureBaseline, tally } from "./measure-kits.mjs";

function fixture(t, finished = "2026-12-21T05:10:00.000Z") {
  const root = mkdtempSync(join(tmpdir(), "dcn-baseline-report-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const kits = join(root, "kits"), parts = join(root, "parts");
  const baseline = join(root, "connector-baseline.next.json"), report = join(root, "RESULTS.md");
  const suite = "a".repeat(40), product = "b".repeat(40);
  const names = ["steam", "ical"], connectors = [];
  const json = (path, value) => writeFileSync(path, JSON.stringify(value));
  for (const [index, name] of names.entries()) {
    const version = "1.0." + index;
    const declaration = JSON.stringify({ coreRevision: "v0.1.0", product: { name, version } });
    const declarationDigest = "sha256:" + createHash("sha256").update(declaration).digest("hex");
    mkdirSync(join(kits, name), { recursive: true });
    writeFileSync(join(kits, name, "declaration.json"), declaration);
    connectors.push({ name, version, declarationDigest, suite, collects: name === "ical" });
    const dir = join(parts, "conformance-batch-0", name);
    mkdirSync(dir, { recursive: true });
    const rows = name === "ical" ? [
      { role: "source-declaration", id: "4.6-3", verdict: "pass" },
      { role: "declaration-publisher", id: "5.5-4", verdict: "not-run", reasons: ["input:signed-statement", "private message"] },
      { role: "declaration-publisher", id: "5.5-3", verdict: "not-applicable", reasons: [] },
    ] : [{ role: "source-declaration", id: "4.6-3", verdict: "fail" }];
    const exit = name === "ical" ? 2 : 1;
    json(join(dir, "records.json"), { rows });
    json(join(dir, "receipt.json"), { name, exit, complete: true, counts: tally(rows), receipt: {
      format: "pdpp-run/1", status: "complete", executor: name === "ical" ? "collection-and-declarations" : "declaration",
      exit, partial: false, cleanup: true, suite, product, built: product,
      declarationDigest, subject: { id: name, version }, finished,
    } });
  }
  json(join(kits, "plan.json"), { batches: [names], connectors });
  return { kits, parts, baseline, report, suite, run: () => captureBaseline(kits, parts, baseline, "1234") };
}

test("record-baseline generates the baseline and dated Markdown from the same complete receipts", (t) => {
  const { baseline, report, suite, run } = fixture(t);
  run();
  const md = readFileSync(report, "utf8");
  const base = JSON.parse(readFileSync(baseline, "utf8"));
  assert.equal(base.suite, suite);
  assert.equal(base.sourceRun, "1234");
  assert.equal(base.connectors.ical.length, 1);
  assert.match(md, /Core text: \[v0\.1\.0 frozen text\]/u);
  assert.ok(md.includes(suite));
  assert.match(md, /CI run 1234/u);
  assert.match(md, /2026-12-21 UTC/u);
  assert.match(md, /2 connector kits: \*\*1 pass, 1 fail, 1 not run/u);
  assert.match(md, /\| ical \| 1\.0\.1 \| 1 \| 0 \| 1 \| `input:signed-statement` \|/u);
  assert.match(md, /\| steam \| 1\.0\.0 \| 0 \| 1 \| 0 \|/u);
  assert.ok(!md.includes("private message"));
  assert.throws(run, /already exists/u);
  assert.equal(readFileSync(report, "utf8"), md);
});

test("does not publish either output for an unbound kit declaration", (t) => {
  const { kits, baseline, report, run } = fixture(t);
  writeFileSync(join(kits, "ical", "declaration.json"), '{"coreRevision":"v1.0.0"}');
  assert.throws(run, /Generated declaration does not match receipt/u);
  assert.equal(existsSync(baseline), false);
  assert.equal(existsSync(report), false);
});

test("does not invent a measurement date from undated receipts", (t) => {
  const { report, run } = fixture(t, null);
  run();
  assert.match(readFileSync(report, "utf8"), /older receipts omit timestamps/u);
});
