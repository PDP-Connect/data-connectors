#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `conformance <connector>` — report a connector's mechanical conformance
 * and unresolved review requirements. Maintenance with inherited gaps uses
 * the separate base/head review in AUTHORING.md.
 *
 * Steps:
 *
 *   1. manifest present + parseable, declares its own streams
 *   2. a test file exists, and its own suite passes
 *   3. pilot-real-shape fixture present (locks emitted-record shape
 *      against schema drift — src/pilot-fixture-test-helper.ts)
 *   4. evidence: a committed replay claim bound to this exact code
 *      (scripts/connector-evidence-summary.ts decides bound/stale/none)
 *   5. coverage: declared coverage strategies are emitted and exercised by
 *      the shared coverage oracle
 *   6. version: a new connector starts at 0.1.0 — ADVISORY
 *   7. shared helpers: jobs done by hand that the package already does — ADVISORY
 *   8. semantics: optional manifest declarations left undecided — ADVISORY
 *   9. mock-mutation verdict (scripts/mock-mutation-check.ts) — ADVISORY
 *
 * Steps 4-8 are pure functions in scripts/conformance-readiness.ts.
 *
 * HONESTY CONTRACT:
 *   - A check that cannot run reports UNKNOWN. It never becomes a PASS.
 *   - required_for_review decides whether a finding blocks conformance.
 *     An advisory checker (such as mock mutation) can be required by a tier.
 *     Optional weaknesses still print as gaps, never as passes.
 *   - Passing every step means "nothing mechanical is wrong". It does NOT
 *     mean the connector works against a real account. The evidence step
 *     describes the bound claim and its limitations; a reviewer separately
 *     assesses real-account evidence (CONNECTOR-REVIEW.md).
 *
 * Usage (from the repository root):
 *   npm run conformance -- <connector>
 *   npm run conformance -- <connector> --json
 *   npm run conformance -- <connector> --static   (skip tests and mock mutation; used by CI)
 * Full mode exits nonzero for every unmet required review check, including
 * UNKNOWN and WEAK. Static mode remains inspection, never review readiness.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { isMainModule } from "@pdpp/connector-protocol";
import { KNOWN_SCAFFOLD_CONNECTORS } from "../src/connector-conformance-roster.ts";
import {
	connectorsDir as CONNECTORS_DIR,
	fixturesDir,
	manifestPath,
	packageRoot as PACKAGE_ROOT,
	repoRoot,
} from "../src/connector-paths.ts";
import { scanConnectorForReasonEmissions } from "../src/reason-emission-scan.ts";
import {
	computeDeclarationDigest,
	computeSourceDigest,
} from "../src/scenario/validate.ts";
import { checkSubmissionBehavior } from "../src/submission-pilot/check.ts";
import {
	checkCoverageProof,
	checkEvidence,
	checkMoreToCome,
	checkSemantics,
	checkSharedHelpers,
	checkVersion,
	declaredNoHttpExemption,
	parseCoverageRegistry,
	type ReadinessManifest,
	requiredForReview,
	type Step,
	type Verdict,
} from "./conformance-readiness.ts";
import { evaluateConnectorEvidence } from "./connector-evidence-summary.ts";
import type { ConnectorMutationResult } from "./mock-mutation-check.ts";

export function checkManifest(connector: string): Step {
	const file = manifestPath(connector);
	if (!existsSync(file)) {
		return {
			detail: `no manifest at connectors/${connector}/manifest.json`,
			name: "manifest",
			nextAction: `create connectors/${connector}/manifest.json — copy the shape of an existing manifest (e.g. connectors/ynab/manifest.json) and declare this connector's streams`,
			verdict: "FAIL",
		};
	}
	try {
		const manifest = JSON.parse(readFileSync(file, "utf8")) as {
			capabilities?: { public_listing?: { tier?: string } };
			streams?: unknown;
		};
		const streams = Array.isArray(manifest.streams)
			? manifest.streams.length
			: 0;
		if (streams === 0) {
			return {
				detail: "manifest declares no streams",
				name: "manifest",
				nextAction: `add at least one entry to the "streams" array in connectors/${connector}/manifest.json`,
				verdict: "FAIL",
			};
		}
		const tier = manifest?.capabilities?.public_listing?.tier ?? "unset";
		return {
			detail: `${streams} stream(s), lifecycle tier "${tier}"`,
			name: "manifest",
			verdict: "PASS",
		};
	} catch (err) {
		return {
			detail: `manifest is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
			name: "manifest",
			nextAction: `fix the JSON syntax error in connectors/${connector}/manifest.json`,
			verdict: "FAIL",
		};
	}
}

type RunConnectorTests = (args: string[]) => {
	status: number | null;
	error?: Error;
};

const runConnectorTests: RunConnectorTests = (args) =>
	spawnSync(process.execPath, args, {
		cwd: PACKAGE_ROOT,
		stdio: "ignore",
		timeout: 300_000,
	});

export function checkTests(
	connector: string,
	connectorsRoot: string = CONNECTORS_DIR,
	runTests: RunConnectorTests = runConnectorTests,
): Step {
	const dir = join(connectorsRoot, connector);
	if (!existsSync(dir)) {
		return {
			detail: `no connector directory at connectors/${connector}`,
			name: "tests",
			nextAction: `create connectors/${connector}/ — copy the layout of an existing connector (index.ts, schemas.ts, *.test.ts)`,
			verdict: "FAIL",
		};
	}
	const testFiles = readdirSync(dir).filter(
		(f) => f.endsWith(".test.ts") && !f.startsWith("__mutation_scratch_"),
	);
	if (testFiles.length === 0) {
		return {
			detail:
				"no test file — cannot be checked, which is not the same as passing",
			name: "tests",
			nextAction: `add a connectors/${connector}/integration.test.ts that exercises real collection logic — see packages/polyfill-connectors/docs/connector-authoring-guide.md`,
			verdict: "UNKNOWN",
		};
	}
	// Only the exit status decides this step, so the suite's output is
	// discarded rather than buffered. Any buffer bound is one a passing suite
	// can outgrow: chatgpt's prints about 72 MB, past the 64 MB this used to
	// hold, and the overflow (ENOBUFS) read as a failing suite.
	const dispatch = join(PACKAGE_ROOT, "scripts/test-dispatch.mjs");
	const paths = testFiles.map((file) => join(dir, file));
	const run = runTests([dispatch, "1", ...paths]);
	if (run.status === 0 && !run.error) {
		return {
			detail: `${testFiles.length} test file(s) pass`,
			name: "tests",
			verdict: "PASS",
		};
	}
	const how = run.error ? `did not finish (${run.error.message})` : "FAILS";
	const command = `node ${[dispatch, "1", ...paths].map((arg) => JSON.stringify(arg)).join(" ")}`;
	return {
		detail: `suite ${how} — run: ${command}`,
		name: "tests",
		nextAction: `run \`${command}\` locally and fix the failing assertion(s) before anything else here matters`,
		verdict: "FAIL",
	};
}

const PILOT_GUIDE =
	'packages/polyfill-connectors/docs/connector-authoring-guide.md, "The pilot-real-shape fixture"';

function pilotProvenance(dir: string): string {
	try {
		const parsed = JSON.parse(
			readFileSync(join(dir, "provenance.json"), "utf8"),
		) as { class?: unknown };
		return typeof parsed.class === "string" ? parsed.class : "unlabelled";
	} catch {
		return "unlabelled";
	}
}

function checkPilotFixture(connector: string): Step {
	const dir = join(fixturesDir(connector), "scrubbed", "pilot-real-shape");
	if (!existsSync(dir)) {
		return {
			detail:
				"no pilot-real-shape fixture — emitted-record shape is not locked against schema drift",
			name: "pilot fixture",
			nextAction: `add connectors/${connector}/fixtures/scrubbed/pilot-real-shape/records/<stream>.jsonl: synthetic rows with the field shapes a real run emits (connector-init writes a starter set), plus a pilot-fixture.test.ts that calls registerPilotFixtureTests. Never commit real account rows there (${PILOT_GUIDE})`,
			verdict: "UNKNOWN",
		};
	}
	const records = join(dir, "records");
	const streams = existsSync(records)
		? readdirSync(records).filter((f) => f.endsWith(".jsonl")).length
		: 0;
	if (streams > 0) {
		return {
			detail: `${streams} stream fixture(s) present (provenance: ${pilotProvenance(dir)})`,
			name: "pilot fixture",
			verdict: "PASS",
		};
	}
	return {
		detail: `${streams} stream fixture(s) present`,
		name: "pilot fixture",
		nextAction: `connectors/${connector}/fixtures/scrubbed/pilot-real-shape/records/ has no .jsonl files — add one synthetic, shape-real file per stream (${PILOT_GUIDE})`,
		verdict: "UNKNOWN",
	};
}

/** The mock-mutation step when the checker produced no result at all. */
export function mockMutationNoResultStep(connector: string): Step {
	return {
		advisory: true,
		detail: "no result",
		mockMutationInconclusive: true,
		name: "mock mutation",
		nextAction: `run \`node --import tsx scripts/mock-mutation-check.ts --connector=${connector}\` directly to see why it produced no result for this connector`,
		verdict: "UNKNOWN",
	};
}

function checkMockMutation(connector: string): Step {
	try {
		const out = execFileSync(
			process.execPath,
			[
				"--import",
				"tsx",
				join(PACKAGE_ROOT, "scripts", "mock-mutation-check.ts"),
				`--connector=${connector}`,
				"--json",
			],
			{ cwd: PACKAGE_ROOT, encoding: "utf8", stdio: "pipe", timeout: 600_000 },
		);
		const parsed = JSON.parse(out) as ConnectorMutationResult[];
		const [first] = parsed;
		if (!first) {
			return mockMutationNoResultStep(connector);
		}
		const { verdict } = first;
		const inconclusive = first.inconclusive.length > 0;
		let nextAction: string | undefined;
		if (inconclusive) {
			nextAction = `fix the failed or incomplete test in the detail above and rerun \`node --import tsx scripts/mock-mutation-check.ts --connector=${connector}\``;
		} else if (verdict === "UNKNOWN") {
			nextAction = `this connector's test(s) have no request-path-matching literal (identifier === "/foo", .startsWith("/foo"), .includes("/foo")) — if it makes real HTTP requests, add a fake-server/route assertion that checks the actual path, not just query params or headers`;
		} else if (verdict === "WEAK") {
			nextAction =
				"one or more path literals are decorative (the suite still passes when corrupted) — see the literal(s) named in the detail above and add an assertion that fails when that exact path is wrong";
		}
		return {
			advisory: true,
			detail: first.detail,
			...(inconclusive ? { mockMutationInconclusive: true } : {}),
			name: "mock mutation",
			...(nextAction ? { nextAction } : {}),
			verdict,
		};
	} catch (err) {
		return {
			advisory: true,
			detail: `could not run: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`,
			mockMutationInconclusive: true,
			name: "mock mutation",
			nextAction: `run \`node --import tsx scripts/mock-mutation-check.ts --connector=${connector}\` directly to see the underlying error`,
			verdict: "UNKNOWN",
		};
	}
}

/** Concatenated non-test source of a connector, for the static readiness checks. */
function connectorSource(connector: string): string {
	const root = join(CONNECTORS_DIR, connector);
	const parts: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir)) {
			const path = join(dir, entry);
			if (statSync(path).isDirectory()) {
				if (!["evidence", "fixtures", "node_modules"].includes(entry)) {
					walk(path);
				}
			} else if (
				/\.(?:[cm]?[jt]s)$/.test(entry) &&
				!/\.test\.[cm]?[jt]s$/.test(entry)
			) {
				parts.push(`// ${relative(root, path)}\n${readFileSync(path, "utf8")}`);
			}
		}
	};
	if (existsSync(root)) {
		walk(root);
	}
	return parts.join("\n");
}

/**
 * Resolved base and manifest (null for a new connector); undefined when no
 * base can be read. CI passes
 * the PR's base commit in CONFORMANCE_BASE_REF; locally the upstream main
 * comes before a fork's own main.
 */
interface ListingManifest {
	capabilities?: { public_listing?: { tier?: string } };
	version?: string;
}

function baseManifest(connector: string):
	| {
			revision: string;
			manifest: ListingManifest | null;
			hasReplayClaim: boolean;
	  }
	| undefined {
	const git = (args: string[]): string =>
		execFileSync("git", args, {
			cwd: repoRoot,
			encoding: "utf8",
			stdio: "pipe",
		});
	const explicitBase = process.env.CONFORMANCE_BASE_REF;
	const refs = explicitBase
		? [explicitBase]
		: ["upstream/main", "origin/main", "main"];
	for (const ref of refs) {
		let revision: string;
		try {
			revision = git([
				"rev-parse",
				"--verify",
				"--quiet",
				`${ref}^{commit}`,
			]).trim();
		} catch {
			continue;
		}
		const path = `${ref}:connectors/${connector}/manifest.json`;
		try {
			git(["cat-file", "-e", path]);
		} catch {
			return { revision, manifest: null, hasReplayClaim: false };
		}
		try {
			return {
				revision,
				manifest: JSON.parse(git(["show", path])) as ListingManifest,
				hasReplayClaim: Boolean(
					git([
						"ls-tree",
						"--name-only",
						ref,
						"--",
						`connectors/${connector}/evidence/claim.json`,
					]).trim(),
				),
			};
		} catch {
			return undefined;
		}
	}
	return undefined;
}

export function readinessSteps(connector: string): Step[] {
	try {
		return readinessStepsOrThrow(connector);
	} catch (err) {
		return [
			{
				detail: `readiness checks could not run: ${err instanceof Error ? err.message : String(err)}`,
				name: "readiness",
				nextAction: `check that every entry in connectors/${connector}/manifest.json "streams" is an object with a "name"`,
				verdict: "FAIL",
			},
		];
	}
}

function readinessStepsOrThrow(connector: string): Step[] {
	const manifestFile = manifestPath(connector);
	const manifest = JSON.parse(
		readFileSync(manifestFile, "utf8"),
	) as ReadinessManifest;
	const dir = join(CONNECTORS_DIR, connector);
	const source = connectorSource(connector);
	const driversFile = join(
		CONNECTORS_DIR,
		"_conformance",
		"coverage-conformance-drivers.ts",
	);
	const registry = parseCoverageRegistry(
		existsSync(driversFile) ? readFileSync(driversFile, "utf8") : "",
	);
	const evidence = evaluateConnectorEvidence(
		connector,
		join(dir, "evidence", "claim.json"),
		computeSourceDigest(dir),
		computeDeclarationDigest(manifestFile),
	);
	const baseline = baseManifest(connector);
	const version = checkVersion(
		manifest,
		baseline
			? baseline.manifest === null
				? null
				: (baseline.manifest.version ?? "")
			: undefined,
	);
	return [
		checkEvidence(connector, evidence.status, {
			claim: evidence.claim,
			malformedError: evidence.malformedError,
			notEstablished: evidence.notEstablished,
		}),
		checkCoverageProof(connector, manifest, source, registry),
		...(version ? [version] : []),
		checkSharedHelpers(source, manifest),
		checkMoreToCome(
			scanConnectorForReasonEmissions(dir).deferredWithoutContinuation.map(
				(found) => ({
					...found,
					file: relative(dir, found.file),
				}),
			),
		),
		checkSemantics(manifest),
	];
}

/**
 * `staticOnly` skips the two steps that execute connector code (its test
 * suite and the mock-mutation run), so CI can report the rest in seconds.
 */
export function runConformance(
	connector: string,
	{
		staticOnly = false,
		submissionPilot = false,
	}: { staticOnly?: boolean; submissionPilot?: boolean } = {},
): Step[] {
	const manifest = checkManifest(connector);
	if (manifest.verdict === "FAIL") {
		return [manifest];
	}
	return [
		manifest,
		...(staticOnly ? [] : [checkTests(connector)]),
		checkPilotFixture(connector),
		...readinessSteps(connector),
		...(staticOnly ? [] : [checkMockMutation(connector)]),
		...(submissionPilot
			? checkSubmissionBehavior(repoRoot, connector, staticOnly)
			: []),
	];
}

const GLYPH: Record<Verdict, string> = {
	ADVISORY: "·",
	FAIL: "✖",
	PASS: "✔",
	UNKNOWN: "?",
	WEAK: "⚠",
};

function reportSubject(connector: string) {
	let revision: string | null = null;
	let clean = false;
	try {
		const git = (args: string[]) =>
			execFileSync(
				"git",
				["--no-replace-objects", "--no-optional-locks", ...args],
				{
					cwd: repoRoot,
					encoding: "utf8",
					stdio: "pipe",
				},
			).trim();
		revision = git(["rev-parse", "--verify", "HEAD^{commit}"]);
		clean =
			git([
				"status",
				"--porcelain=v1",
				"--untracked-files=all",
				"--ignore-submodules=none",
			]) === "";
	} catch {
		// Local checks still work outside Git; such a report cannot bind a PR.
	}
	const digest = (read: () => string): string | null => {
		try {
			return read();
		} catch {
			return null;
		}
	};
	return {
		revision,
		clean,
		source_digest: digest(() =>
			computeSourceDigest(join(CONNECTORS_DIR, connector)),
		),
		declaration_digest: digest(() =>
			computeDeclarationDigest(manifestPath(connector)),
		),
	};
}

type ReviewFinding = Step & { required_for_review: boolean };

function requiredReviewGaps(steps: readonly ReviewFinding[]): ReviewFinding[] {
	return steps.filter(
		(step) => step.required_for_review && step.verdict !== "PASS",
	);
}

export function jsonReport(
	connector: string,
	staticOnly: boolean,
	subject: ReturnType<typeof reportSubject>,
	isKnownScaffold: boolean,
	steps: Step[],
) {
	let manifest: ListingManifest = {};
	try {
		manifest = JSON.parse(readFileSync(manifestPath(connector), "utf8"));
	} catch {
		/* The manifest step reports this failure. */
	}
	const declaredTier = manifest?.capabilities?.public_listing?.tier;
	const tier =
		declaredTier &&
		["development", "preview", "supported"].includes(declaredTier)
			? declaredTier
			: null;
	const baseline = baseManifest(connector);
	const baselineTier = baseline?.manifest?.capabilities?.public_listing?.tier;
	const legacyPromotion =
		(tier === "preview" || tier === "supported") &&
		(tier === baselineTier ||
			(baselineTier === "supported" && tier === "preview")) &&
		baseline?.hasReplayClaim === false;
	const entry = join(CONNECTORS_DIR, connector, "index.ts");
	const noHttpReason = existsSync(entry)
		? declaredNoHttpExemption(readFileSync(entry, "utf8"))
		: undefined;
	const findings = steps.map((step) => ({
		...step,
		...(step.name === "mock mutation" &&
		noHttpReason &&
		!step.mockMutationInconclusive &&
		(step.verdict === "UNKNOWN" || step.verdict === "PASS")
			? {
					detail: `${step.detail}; author declares no HTTP requests: ${noHttpReason}`,
				}
			: {}),
		required_for_review: requiredForReview(step, {
			isKnownScaffold,
			promotedTier: tier === "preview" || tier === "supported",
			legacyPromotion,
			noHttpExemption: Boolean(noHttpReason),
		}),
	}));
	if (!baseline && (tier === "preview" || tier === "supported")) {
		findings.push({
			name: "base context",
			verdict: "UNKNOWN",
			detail:
				"base revision is unavailable; tier-dependent legacy requirements cannot be established",
			nextAction:
				"fetch the intended base and set CONFORMANCE_BASE_REF to its commit SHA; an invalid explicit ref is not replaced by a different branch",
			required_for_review: true,
		});
	}

	// `pdpp.conformance-report/1` permits additive fields; consumers validate known fields and ignore unknown keys.
	return {
		schema: "pdpp.conformance-report/1",
		base_revision: baseline?.revision ?? null,
		connector,
		tier,
		mode: staticOnly ? "static" : "full",
		review_ready: !staticOnly && requiredReviewGaps(findings).length === 0,
		subject,
		isKnownScaffold,
		steps: findings,
	};
}

function main(): void {
	const args = process.argv.slice(2);
	const jsonOut = args.includes("--json");
	const staticOnly = args.includes("--static");
	const submissionPilot = args.includes("--submission-pilot");
	const connector = args.find((a) => !a.startsWith("--"));
	if (!connector) {
		console.error(
			"usage: conformance <connector> [--json] [--static] [--submission-pilot]",
		);
		process.exit(2);
	}

	const before = reportSubject(connector);
	const steps = runConformance(connector, { staticOnly, submissionPilot });
	const subject = reportSubject(connector);
	if (JSON.stringify(before) !== JSON.stringify(subject)) {
		subject.clean = false;
	}
	const isKnownScaffold = (
		KNOWN_SCAFFOLD_CONNECTORS as readonly string[]
	).includes(connector);
	const report = jsonReport(
		connector,
		staticOnly,
		subject,
		isKnownScaffold,
		steps,
	);

	if (jsonOut) {
		console.log(JSON.stringify(report, null, 2));
	} else {
		console.log(`\nconformance: ${connector}\n`);
		if (isKnownScaffold) {
			console.log(
				`NOTE: ${connector} is a KNOWN SCAFFOLD (src/connector-conformance-roster.ts) — it emits an unconditional SKIP_RESULT and does not collect yet. The pilot-fixture, evidence, coverage and mock-mutation gaps below are expected until real collection is wired up; they are not this connector's next action. Wiring the collector is.\n`,
			);
		}
		for (const s of steps) {
			console.log(`${GLYPH[s.verdict]} ${s.name.padEnd(16)} ${s.detail}`);
			if (s.nextAction) {
				console.log(`  → ${s.nextAction}`);
			}
		}
		const gaps = requiredReviewGaps(report.steps);
		if (staticOnly) {
			console.log(
				"\nStatic inspection only — full review readiness is not established.",
			);
			const failures = report.steps.filter(
				(step) => !step.advisory && step.verdict === "FAIL",
			);
			if (failures.length > 0) {
				console.log(
					`NOT READY — ${failures.length} blocking failure(s): ${failures.map((step) => step.name).join(", ")}.`,
				);
			}
		} else if (gaps.length > 0) {
			console.log(
				`\nCONFORMANCE NOT PASSED — ${gaps.map((step) => `${step.name}: ${step.verdict}`).join(", ")}.`,
			);
		} else {
			console.log("\nRequired review checks passed.");
			const optionalGaps = report.steps.filter(
				(step) =>
					!step.required_for_review &&
					["UNKNOWN", "WEAK", "FAIL"].includes(step.verdict),
			);
			if (optionalGaps.length > 0) {
				console.log(
					`Unresolved optional checks — ${optionalGaps.map((step) => `${step.name}: ${step.verdict}`).join(", ")}. These are gaps, not passes; disclose their reasons in the PR.`,
				);
			}
			console.log(
				"This does not establish every stream against a live account.",
			);
		}
	}

	const failed = staticOnly
		? steps.some((step) => !step.advisory && step.verdict === "FAIL")
		: !report.review_ready;
	process.exit(failed ? 1 : 0);
}

if (isMainModule(import.meta.url)) {
	main();
}
