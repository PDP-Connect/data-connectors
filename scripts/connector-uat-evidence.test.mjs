// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { prepareEvidence } from "./connector-uat-evidence.mjs";

const hash = (text) => createHash("sha256").update(text).digest("hex");
const revision = "1".repeat(40);
const profile = JSON.stringify({ protocol_version: "0.1.0", version: "1.2.3" });
const annotation = {
  "dev.pdpp.connector.key": "test-app",
  "org.opencontainers.image.revision": revision,
  "org.opencontainers.image.version": "1.2.3",
};
const artifact = JSON.stringify({
  annotations: annotation,
  layers: [{ mediaType: "application/vnd.pdpp.connector.profile.v1+json", digest: `sha256:${hash(profile)}` }],
});
const report = {
  connector: "test_app",
  mode: "full",
  review_ready: false,
  schema: "pdpp.conformance-report/1",
  subject: { revision, clean: true, declaration_digest: hash(profile), source_digest: "a".repeat(64) },
  steps: [{ name: "coverage", verdict: "UNKNOWN", required_for_review: true, detail: "local diagnostic" }],
};
const input = { report, profile, artifact, digest: `sha256:${hash(artifact)}`, runDate: "2026-12-03" };

test("names only the exact released subject and preserves the pending required check", () => {
  const { index, evidence } = prepareEvidence(input);
  assert.equal(index.artifact_digest, input.digest);
  assert.equal(index.collection_profile_version, "0.1.0");
  assert.equal(index.report_sha256, hash(evidence));
  const result = JSON.parse(evidence);
  assert.equal(result.reviewReady, false);
  assert.deepEqual(result.checks, [{ name: "coverage", verdict: "UNKNOWN", required: true }]);
});

test("refuses different profile bytes, artifact bytes, or source revision", () => {
  for (const change of [
    { profile: `${profile}\n` },
    { artifact: `${artifact}\n` },
    { report: { ...report, subject: { ...report.subject, revision: "2".repeat(40) } } },
    { report: { ...report, subject: { ...report.subject, clean: false } } },
  ]) {
    assert.throws(() => prepareEvidence({ ...input, ...change }));
  }
});

test("evidence refuses invalid calendar dates and malformed collection shapes", async (t) => {
  await t.test("UTC calendar", () => {
    assert.throws(() => prepareEvidence({ ...input, runDate: "2026-02-30" }), /valid UTC calendar date/);
    assert.equal(prepareEvidence({ ...input, runDate: "2024-02-29" }).index.run_date, "2024-02-29");
  });
  await t.test("layers", () => {
    for (const layers of [{}, [null]]) {
      const malformed = JSON.stringify({ annotations: annotation, layers });
      assert.throws(() => prepareEvidence({
        ...input, artifact: malformed, digest: `sha256:${hash(malformed)}`,
      }), /invalid layer evidence/);
    }
  });
  await t.test("steps", () => {
    for (const steps of [{}, [null]]) {
      assert.throws(() => prepareEvidence({ ...input, report: { ...report, steps } }), /invalid checks/);
    }
  });
});

test("workflow keeps released fixtures on the subject side of the trust boundary", () => {
  const workflow = readFileSync(new URL("../.github/workflows/connector-uat-evidence.yml", import.meta.url), "utf8");
  const launch = workflow.slice(workflow.indexOf("- name: Run fixture checks on the released source"), workflow.indexOf("- name: Prepare shareable evidence"));
  assert.match(launch, /--ro-bind "\$GITHUB_WORKSPACE" \/trusted/);
  assert.match(launch, /--bind "\$subject" \/subject/);
  assert.match(launch, /--clearenv/);
  assert.match(launch, /run_isolated npm ci --ignore-scripts/);
  assert.match(launch, /run_isolated npm ci --ignore-scripts --prefix packages\/polyfill-connectors\/test-tools/);
  assert.match(launch, /run_isolated --unshare-net npm --silent run conformance/);
  assert.doesNotMatch(launch, /^\s+(?:npm ci|scripts\/test-sandbox\/test-sandbox)/m);
});
