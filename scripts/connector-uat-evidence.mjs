// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const PROFILE = "application/vnd.pdpp.connector.profile.v1+json";
const VERDICTS = new Set(["PASS", "FAIL", "UNKNOWN", "WEAK", "ADVISORY", "SKIP"]);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The caller verifies the registry publisher signature before preparing the evidence. */
export function prepareEvidence({ report, profile, artifact, digest, runDate }) {
  if (digest !== `sha256:${hash(artifact)}`) throw new Error("Connector manifest digest mismatch.");
  const manifest = JSON.parse(artifact);
  const validDay = typeof runDate === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(runDate)
    ? new Date(`${runDate}T00:00:00.000Z`) : null;
  if (!validDay || !Number.isFinite(validDay.getTime()) || validDay.toISOString().slice(0, 10) !== runDate) {
    throw new Error("Evidence run date must be a valid UTC calendar date.");
  }
  if (!Array.isArray(manifest?.layers) || manifest.layers.some((layer) =>
    !layer || typeof layer !== "object" || Array.isArray(layer) ||
    typeof layer.mediaType !== "string" || typeof layer.digest !== "string"
  )) {
    throw new Error("The artifact contains invalid layer evidence.");
  }
  if (!Array.isArray(report?.steps) || report.steps.some((step) =>
    !step || typeof step !== "object" || Array.isArray(step)
  )) {
    throw new Error("The report contains invalid checks.");
  }
  const connectorKey = manifest.annotations?.["dev.pdpp.connector.key"];
  const revision = manifest.annotations?.["org.opencontainers.image.revision"];
  const version = manifest.annotations?.["org.opencontainers.image.version"];
  if (!/^[a-z0-9-]+$/u.test(connectorKey ?? "") || !/^[a-f0-9]{40}$/u.test(revision ?? "")) {
    throw new Error("The artifact must identify its connector and source revision.");
  }
  const profileLayers = manifest.layers.filter((layer) => layer.mediaType === PROFILE);
  const profileDigest = hash(profile);
  if (profileLayers.length !== 1 || profileLayers[0].digest !== `sha256:${profileDigest}`) {
    throw new Error("The Collection Profile does not match the artifact layer.");
  }
  const declaration = JSON.parse(profile);
  if (!version || version !== declaration.version || !declaration.protocol_version) {
    throw new Error("The artifact and Collection Profile versions must agree.");
  }
  if (
    report.schema !== "pdpp.conformance-report/1" ||
    report.mode !== "full" ||
    report.connector?.replaceAll("_", "-") !== connectorKey ||
    report.subject?.revision !== revision ||
    report.subject?.clean !== true ||
    report.subject?.declaration_digest !== profileDigest ||
    !/^[a-f0-9]{64}$/u.test(report.subject?.source_digest ?? "")
  ) {
    throw new Error("The report must cover the artifact’s exact clean source and Collection Profile.");
  }
  const checks = report.steps.map(({ name, verdict, required_for_review: required }) => {
    if (typeof name !== "string" || !name || !VERDICTS.has(verdict) || typeof required !== "boolean") {
      throw new Error("The report contains an invalid check.");
    }
    return { name, verdict, required };
  });
  const required = checks.filter((check) => check.required);
  if (required.length === 0) throw new Error("The report must include required checks.");
  const index = {
    artifact_digest: digest,
    collection_profile_version: declaration.protocol_version,
    connector_key: connectorKey,
    environment: "fixture",
    run_date: runDate,
  };
  const evidence = `${JSON.stringify({
    schema: "pdpp.connector-test-evidence/1",
    ...index,
    version,
    revision,
    sourceSha256: report.subject.source_digest,
    profileSha256: profileDigest,
    scope: "Offline checks on the exact connector source revision and Collection Profile published in the artifact",
    reviewReady: report.review_ready === true && required.every((check) => check.verdict === "PASS"),
    checks,
  }, null, 2)}\n`;
  return { index: { ...index, report_sha256: hash(evidence) }, evidence };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , reportPath, manifestPath, profilePath, digest, runDate, out] = process.argv;
  if (!out || !/^\d{4}-\d{2}-\d{2}$/u.test(runDate)) {
    throw new Error("Usage: connector-uat-evidence.mjs REPORT MANIFEST PROFILE DIGEST YYYY-MM-DD OUT");
  }
  const [report, artifact, profile] = await Promise.all(
    [reportPath, manifestPath, profilePath].map((file) => readFile(file, "utf8")),
  );
  const result = prepareEvidence({ report: JSON.parse(report), artifact, profile, digest, runDate });
  await mkdir(out, { recursive: true });
  await writeFile(join(out, `${result.index.report_sha256}.json`), result.evidence);
  await writeFile(join(out, "index.json"), `${JSON.stringify([result.index], null, 2)}\n`);
}
