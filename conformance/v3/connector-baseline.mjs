// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
export const baselineFormat = "connector-conformance-baseline/v1";
const verdicts = new Set(["pass", "fail", "not-run", "not-applicable"]);
const connectorKey = /^[a-z0-9][a-z0-9-]*$/u;
const recordPart = (value) => typeof value === "string" && value.trim().length > 0;

// The gate reads only passes and fails, so the baseline keeps only those (an absent record is neither).
const baselineVerdicts = new Set(["pass", "fail"]);
// Public protocol reason codes only; never render a diagnostic or raw log line.
const reasonCode = /^[a-z][a-z0-9-]*(?::[a-zA-Z0-9._-]+)*$/u;
const coreRevisionPattern = /^v[0-9]+\.[0-9]+\.[0-9]+$/u;

function index(rows, { allowed = verdicts, allowEmpty = false } = {}) {
  if (!Array.isArray(rows) || (rows.length === 0 && !allowEmpty)) throw new Error("missing or empty records");
  const value = new Map();
  for (const { id, role, verdict } of rows) {
    if (!recordPart(id) || !recordPart(role) || !allowed.has(verdict)) throw new Error("invalid record identity or verdict");
    const key = JSON.stringify([role, id]);
    if (value.has(key)) throw new Error("duplicate record " + key);
    value.set(key, verdict);
  }
  return value;
}

export function runReceiptProblem(run, exit, planned) {
  if (run?.format !== "pdpp-run/1") return "missing or unsupported run receipt";
  if (run.exit !== exit) return "recorded run exit does not match suite exit";
  if (run.partial !== false) return "recorded run is partial or does not say";
  if (run.status !== "complete" || run.cleanup !== true) return "recorded run or cleanup is incomplete";
  const executor = planned.collects ? "collection-and-declarations" : "declaration";
  if (run.executor !== executor) return "recorded run executor does not match the planned connector kit";
  if (typeof planned.version !== "string" || !planned.version ||
      !/^sha256:[0-9a-f]{64}$/u.test(planned.declarationDigest ?? "") ||
      run.subject?.id !== planned.name || run.subject?.version !== planned.version ||
      run.declarationDigest !== planned.declarationDigest) {
    return "recorded run subject does not match the planned connector and version";
  }
  if (!/^[0-9a-f]{40}$/u.test(planned.suite ?? "") || run.suite !== planned.suite) {
    return "recorded run suite does not match the plan";
  }
  if (!/^[0-9a-f]{40}$/u.test(run.product ?? "") || run.built !== run.product) {
    return "recorded run build does not match its product pin";
  }
}

export function connectorOutputs(plan, parts) {
  const names = new Set(plan.connectors.map(({ name }) => name));
  const results = new Map();
  const batchOf = new Map();
  if (!names.size || names.size !== plan.connectors.length) throw new Error("invalid connector plan");
  for (const [i, batch] of plan.batches.entries()) {
    for (const name of batch) {
      if (!names.has(name) || !connectorKey.test(name) || batchOf.has(name)) throw new Error("invalid batch assignment: " + name);
      batchOf.set(name, i);
    }
  }
  for (const planned of plan.connectors) {
    const { name } = planned;
    let receipt;
    try {
      if (!batchOf.has(name)) throw new Error("no planned batch");
      const dir = join(parts, "conformance-batch-" + batchOf.get(name), name);
      receipt = readJson(join(dir, "receipt.json"));
      if (receipt?.name !== name) throw new Error("receipt connector does not match");
      if (![0, 1, 2].includes(receipt.exit)) throw new Error("unexpected suite exit " + receipt.exit);
      if (receipt.complete !== true) throw new Error("incomplete receipt");
      const problem = runReceiptProblem(receipt.receipt, receipt.exit, planned);
      if (problem) throw new Error(problem);
      const { rows } = readJson(join(dir, "records.json"));
      const records = index(rows);
      const counts = { pass: 0, fail: 0, "not-run": 0 };
      for (const verdict of records.values()) if (Object.hasOwn(counts, verdict)) counts[verdict] += 1;
      if (Object.keys(counts).some((key) => receipt.counts?.[key] !== counts[key])) {
        throw new Error("receipt counts do not match record rows");
      }
      const notRunReasons = [...new Set(rows.filter(({ verdict }) => verdict === "not-run")
        .flatMap(({ reasons }) => Array.isArray(reasons) ? reasons : [])
        .filter((code) => typeof code === "string" && code.length <= 100 && reasonCode.test(code)))].sort();
      results.set(name, { receipt, records, notRunReasons });
    } catch (error) {
      const reason = error.code === "ENOENT" ? (receipt ? "missing records" : "missing receipt") :
        error instanceof SyntaxError ? "malformed receipt or records JSON" : error.message;
      results.set(name, { receipt, reason });
    }
  }
  return results;
}

function recordsFor(rows) {
  // The JSON tuple key keeps (role,id) opaque and distinct, even for IDs reused across roles.
  return [...rows].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, verdict]) => {
    const [role, id] = JSON.parse(key);
    return { role, id, verdict };
  });
}

function renderResults(outputs, { suite, sourceRun, coreRevision }) {
  if (!coreRevisionPattern.test(coreRevision ?? "")) throw new Error("one generated kit Core text revision is required");
  const rows = [], totals = { pass: 0, fail: 0, "not-run": 0 };
  const finished = [];
  for (const [name, { receipt, notRunReasons }] of [...outputs].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const run = receipt.receipt;
    const { pass, fail, "not-run": notRun } = receipt.counts;
    totals.pass += pass;
    totals.fail += fail;
    totals["not-run"] += notRun;
    if (run.finished && Number.isFinite(Date.parse(run.finished))) finished.push(run.finished);
    const reasonList = notRunReasons?.length ? notRunReasons.map((code) => "\u0060" + code + "\u0060").join(", ") :
      notRun ? "No reason code recorded" : "—";
    const version = /^[a-zA-Z0-9.+-]+$/u.test(run.subject.version) ? run.subject.version : "Version not displayable";
    rows.push("| " + name + " | " + version + " | " + pass + " | " + fail + " | " + notRun + " | " + reasonList + " |");
  }
  const source = "[CI run " + sourceRun + "](https://github.com/PDP-Connect/data-connectors/actions/runs/" + sourceRun + ")";
  const dates = finished.map((time) => new Date(time).toISOString().slice(0, 10)).sort();
  const date = dates.length === outputs.size ? (dates[0] === dates.at(-1) ? dates[0] + " UTC" :
    dates[0] + " to " + dates.at(-1) + " UTC") : "See " + source + " (older receipts omit timestamps)";
  return [
    "# Measured PDPP connector conformance", "",
    "- Suite revision: `" + suite + "`",
    "- Core text: [" + coreRevision + " frozen text](https://github.com/PDP-Connect/pdpp/blob/" + suite + "/packages/conformance-suite/spec/spec-core.md)",
    "- Source: " + source,
    "- Measurement completed: " + date,
    "",
    "Across " + outputs.size + " connector kits: **" + totals.pass + " pass, " + totals.fail + " fail, " + totals["not-run"] + " not run.**",
    "",
    "These are scoped observations, chiefly about published declarations. Not-run and not-applicable records are not passes; roles outside the kit are not assessed. A declaration check does not mean the connector ran.",
    "",
    "| Connector | Published version | Pass | Fail | Not run | Not-run reason codes |",
    "| --- | --- | ---: | ---: | ---: | --- |",
    ...rows, "",
  ].join("\n");
}

export function recordBaseline(outputs, destination, sourceRun, report) {
  if (!/^[0-9]+$/u.test(sourceRun ?? "")) throw new Error("expected the GitHub Actions source run ID");
  const entries = [];
  const suites = new Set();
  for (const [name, { receipt, records, reason }] of [...outputs].sort()) {
    if (!records) throw new Error(name + ": " + reason);
    suites.add(receipt?.receipt?.suite);
    entries.push([name, recordsFor([...records].filter(([, verdict]) => baselineVerdicts.has(verdict)))]);
  }
  const [suite] = suites;
  if (suites.size !== 1 || !/^[0-9a-f]{40}$/u.test(suite ?? "")) throw new Error("receipts must name one suite revision");
  const baseline = JSON.stringify({
    format: baselineFormat, sourceRun, suite, connectors: Object.fromEntries(entries),
  }, null, 2) + "\n";
  const markdown = report && renderResults(outputs, { suite, sourceRun, coreRevision: report.coreRevision });
  if (report && existsSync(report.path)) throw new Error("Results file already exists: choose a fresh output directory");
  writeFileSync(destination, baseline, { flag: "wx" });
  if (report) {
    try {
      writeFileSync(report.path, markdown, { flag: "wx" });
    } catch (error) {
      // Do not leave a newly recorded baseline without its paired report.
      unlinkSync(destination);
      throw error;
    }
  }
}

export function compareToBaseline(outputs, baseline) {
  if (baseline?.format !== baselineFormat || !baseline.connectors ||
      typeof baseline.connectors !== "object" || Array.isArray(baseline.connectors)) {
    throw new Error("invalid connector baseline format");
  }
  const errors = [], regressions = [], gains = [], knownFails = [];
  // A baseline from another suite revision has another record set: record a new one with the pin change.
  for (const [name, { receipt }] of outputs) {
    const suite = receipt?.receipt?.suite;
    if (suite && suite !== baseline.suite) errors.push(name + ": measured by suite " + suite + ", baseline is from " + (baseline.suite ?? "no recorded suite") + "; record a new baseline with the pin change");
  }
  // A connector dropped from the plan must not take its passes with it unnoticed.
  for (const name of Object.keys(baseline.connectors)) {
    if (!outputs.has(name)) errors.push(name + ": in the baseline but not measured; retire it by recording a new baseline");
  }
  for (const [name, { records, reason }] of outputs) {
    if (!Object.hasOwn(baseline.connectors, name)) errors.push(name + ": no committed baseline row");
    if (!records) errors.push(name + ": " + reason);
    if (!records || !Object.hasOwn(baseline.connectors, name)) continue;
    let base;
    try {
      base = index(baseline.connectors[name], { allowed: baselineVerdicts, allowEmpty: true });
    } catch (error) {
      errors.push(name + ": invalid baseline rows (" + error.message + ")");
      continue;
    }
    for (const key of new Set([...base.keys(), ...records.keys()])) {
      const before = base.get(key) ?? "neither pass nor fail";
      const after = records.get(key) ?? "missing";
      const [role, id] = JSON.parse(key);
      const label = name + " / " + role + " / " + id;
      const change = label + ": " + before + " -> " + after;
      if ((before === "pass" && after !== "pass") || (after === "fail" && before !== "fail")) {
        regressions.push(change);
      } else if (before === "fail" && after === "fail") {
        knownFails.push(label);
      } else if (after === "pass" && before !== "pass") {
        gains.push(change);
      }
    }
  }
  return { errors, regressions, gains, knownFails };
}
