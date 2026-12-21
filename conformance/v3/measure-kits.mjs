// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { baselineFormat, compareToBaseline, connectorOutputs, readJson, recordBaseline, runReceiptProblem } from "./connector-baseline.mjs";

const baselinePath = fileURLToPath(new URL("../connector-baseline.json", import.meta.url));

const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const write = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
const found = (path) => existsSync(path) ? read(path) : undefined;
const priority = (codes) => codes.some((code) => ![0, 1, 2, 64].includes(code)) ? 70 :
  codes.includes(64) ? 64 : codes.includes(2) ? 2 : codes.includes(1) ? 1 : 0;

export function tally(rows) {
  const result = { pass: 0, fail: 0, "not-run": 0 };
  for (const { verdict } of rows) {
    if (Object.hasOwn(result, verdict)) result[verdict] += 1;
  }
  return result;
}

const known = (value, choices) => choices.includes(value) ? value : undefined;
const pin = (value) => typeof value === "string" && /^[0-9a-f]{40}$/u.test(value) ? value : undefined;

export function publicRunReceipt(run, planned) {
  if (!run) return undefined;
  const declarationDigest = typeof run.digests?.declaration === "string" &&
    /^sha256:[0-9a-f]{64}$/u.test(run.digests.declaration) ? run.digests.declaration : undefined;
  return {
    format: known(run.format, ["pdpp-run/1"]),
    status: known(run.status, ["complete", "failed", "refused", "running"]),
    executor: known(run.executor, ["declaration", "collection-and-declarations"]),
    exit: Number.isSafeInteger(run.exit) ? run.exit : undefined,
    partial: typeof run.partial === "boolean" ? run.partial : undefined,
    suite: pin(run.suite?.revision),
    product: pin(run.subject?.pins?.product),
    built: pin(run.built?.reported?.product),
    cleanup: run.cleanup?.ok === true,
    finished: typeof run.finished === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(run.finished) ?
      run.finished : undefined,
    declarationDigest,
    subject: {
      id: typeof run.subject?.id === "string" && /^[a-z0-9][a-z0-9-]*$/u.test(run.subject.id) ? run.subject.id : undefined,
      // Version comes from the plan only after the suite's exact declaration digest binds it.
      version: declarationDigest && declarationDigest === planned.declarationDigest ? planned.version : undefined,
    },
  };
}

export function refusalReason(exit) {
  return exit === 64 ? { code: "suite-intake-refused", exit } : undefined;
}


function batch([kits, index, suite, scratch, output]) {
  const plan = read(join(kits, "plan.json"));
  const names = plan.batches[Number(index)];
  if (!names?.length) throw new Error("Expected a nonempty planned batch");
  const repo = process.cwd();
  const git = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" });
  const product = git.stdout?.trim();
  if (git.status !== 0 || !/^[a-f0-9]{40}$/u.test(product ?? "")) throw new Error("Expected a checked-out product SHA");
  const status = [];
  mkdirSync(scratch, { recursive: true });
  mkdirSync(output, { recursive: true });
  const connectors = new Map(plan.connectors.map((planned) => [planned.name, planned]));
  for (const name of names) {
    const planned = connectors.get(name);
    if (!planned) throw new Error("Connector missing from batch plan");
    if (!/^[a-z0-9][a-z0-9-]*$/u.test(name)) throw new Error("Unexpected connector key");
    const raw = join(scratch, name);
    const publicDir = join(output, name);
    mkdirSync(publicDir);
    const descriptor = openSync(join(scratch, name + ".log"), "wx", 0o600);
    let exit;
    try {
      const run = spawnSync(process.execPath, [
        "--import", "tsx", "src/cli.ts", "run", "--product", resolve(kits, name),
        "--pin", "product=" + product, "--executor", "suite", "--suite-arg=--assessment-public",
        "--pass-env", "DATA_CONNECTORS_CHECKOUT", "--out", raw,
      ], { cwd: suite, env: { ...process.env, DATA_CONNECTORS_CHECKOUT: repo }, stdio: ["ignore", descriptor, descriptor] });
      exit = run.status ?? 70;
    } finally {
      closeSync(descriptor);
    }
    let counts, roles, receipt, complete = false;
    try {
      const run = found(join(raw, "run.json"));
      receipt = publicRunReceipt(run, planned);
      if ([0, 1, 2].includes(exit) && !runReceiptProblem(receipt, exit, planned) && receipt.product === product) {
        const records = found(join(raw, "records.json"));
        if (Array.isArray(records?.rows)) {
          const rows = records.rows.map(({ id, role, verdict, reasons, cases }) => ({ id, role, verdict, reasons, cases }));
          counts = tally(rows);
          roles = Object.fromEntries([...new Set(rows.map(({ role }) => role))].map((role) =>
            [role, tally(rows.filter((row) => row.role === role))]));
          write(join(publicDir, "records.json"), { format: records.format, counts, rows });
          const assessment = join(raw, "executor", "assessment.json");
          if (existsSync(assessment)) copyFileSync(assessment, join(publicDir, "assessment.json"));
          const collect = found(join(raw, "executor", "collect", "summary.json"));
          if (Array.isArray(collect)) {
            write(join(publicDir, "collect-summary.json"), collect.map(({ run, clean }) =>
              ({ run, clean: clean && { exit: clean.exit, status: clean.status, records: clean.records } })));
          }
          complete = true;
        }
      }
    } catch {
      // A corrupt or incomplete output is not evidence of a pass; still publish this connector's receipt.
    }
    // Mixed stdout/stderr is runner-private; expose only the structured exit classification.
    write(join(publicDir, "receipt.json"), { name, exit, complete, counts, roles, receipt, refusal: refusalReason(exit) });
    status.push(exit <= 2 && !complete ? 70 : exit);
  }
  return priority(status);
}

export function result([kits, parts, baseline = baselinePath]) {
  const plan = read(join(kits, "plan.json"));
  const outputs = connectorOutputs(plan, parts);
  const lines = [
    "## Connector conformance",
    "",
    "| Connector | Published version | Suite exit | Receipt | Pass | Fail | Not run | Executor |",
    "|---|---|---:|---|---:|---:|---:|---|",
  ];
  for (const { name, version } of plan.connectors) {
    const row = outputs.get(name)?.receipt;
    const code = row?.exit;
    const state = !row ? "missing output" : code === 64 ? "intake refused" : code === 2 ? "evidence incomplete" :
      code === 1 ? "measured failure" : code === 0 ? "measured pass" : "runner failure";
    lines.push(`| ${name} | ${version} | ${code ?? "—"} | ${state}${row?.complete ? "" : " (no complete receipt)"} | ${row?.counts?.pass ?? "—"} | ${row?.counts?.fail ?? "—"} | ${row?.counts?.["not-run"] ?? "—"} | ${row?.receipt?.executor ?? "—"} |`);
  }
  const refusals = plan.connectors.flatMap(({ name }) => {
    const refusal = refusalReason(outputs.get(name)?.receipt?.exit);
    return refusal ? [name + ": " + refusal.code + " (exit " + refusal.exit + ")"] : [];
  });
  if (refusals.length) lines.push("", "Suite refusals:", "", ...refusals.map((line) => "- " + line));
  lines.push("", "No collect fixture: " + (plan.connectors.filter(({ collects }) => !collects).map(({ name }) => name).join(", ") || "none"));
  lines.push("", "Lagging published subjects: " + (plan.problems.missing.map(({ connector_key, version }) => connector_key + " (manifest " + version + ")").join(", ") || "none"));
  lines.push("", "Shared declaration digests: " + (plan.problems.shared.map(({ connector_keys, digest }) => connector_keys.join(" / ") + " (" + digest + ")").join("; ") || "none"));
  let comparison;
  try {
    comparison = compareToBaseline(outputs, readJson(baseline));
  } catch (error) {
    const reason = error.code === "ENOENT" ? "Missing committed connector baseline; see conformance/HOW-TO-RUN.md." : error.message;
    comparison = compareToBaseline(outputs, { format: baselineFormat, connectors: {} });
    comparison.errors = [reason, ...comparison.errors.filter((entry) => !entry.endsWith(": no committed baseline row"))];
  }
  for (const [title, entries] of Object.entries({ "Receipt or baseline problems": comparison.errors,
    Regressions: comparison.regressions, Gains: comparison.gains, "Known failures": comparison.knownFails })) {
    lines.push("", "### " + title, "", ...(entries.length ? entries.map((entry) => "- " + entry) : ["None."]));
  }
  const summary = lines.join("\n") + "\n";
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  else process.stdout.write(summary);
  return comparison.errors.length ? 70 : comparison.regressions.length ? 1 : 0;
}
export function captureBaseline(kits, parts, destination, sourceRun) {
  const plan = read(join(kits, "plan.json"));
  const outputs = connectorOutputs(plan, parts);
  const coreRevisions = new Set();
  for (const [name, { records, reason }] of outputs) {
    if (!records) throw new Error(name + ": " + reason);
    const planned = plan.connectors.find((entry) => entry.name === name);
    const declaration = readFileSync(join(kits, name, "declaration.json"), "utf8");
    const digest = "sha256:" + createHash("sha256").update(declaration).digest("hex");
    if (digest !== planned.declarationDigest) throw new Error("Generated declaration does not match receipt for " + name);
    coreRevisions.add(JSON.parse(declaration).coreRevision);
  }
  if (coreRevisions.size !== 1) throw new Error("connector kit declarations must name one Core text");
  recordBaseline(outputs, destination, sourceRun, {
    path: join(dirname(resolve(destination)), "RESULTS.md"),
    coreRevision: [...coreRevisions][0],
  });
}

const [mode, ...args] = process.argv.slice(2);
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (mode === "record-baseline") {
    const [kits, parts, destination, sourceRun] = args;
    if (args.length !== 4) throw new Error("usage: record-baseline <kits> <parts> <new-baseline-path> <source-run-id>");
    captureBaseline(kits, parts, destination, sourceRun);
  } else {
    process.exitCode = mode === "batch" ? batch(args) : mode === "result" ? result(args) : 64;
  }
}
