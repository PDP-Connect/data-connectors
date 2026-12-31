#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * scenario-record — the live-capture half of the developer capture→verify
 * loop for the connector-verification scenario harness (src/scenario/*.ts).
 *
 * Runs a connector's own entrypoint as a real subprocess
 * (`node --import tsx connectors/<name>/index.ts`, START on stdin, JSONL
 * RECORD/STATE/DONE on stdout), like `bin/connector-dev.ts` except that
 * connector-dev strips types natively instead of loading tsx, and with the
 * subprocess's `globalThis.fetch` patched via a `NODE_OPTIONS --import
 * <preload>` module (src/scenario/subprocess-fetch-preloads.ts's
 * `writeRecordPreload`) so every HTTP interaction it makes is captured. The
 * preload's `fetch` passes THROUGH to whatever `fetch` the subprocess would
 * otherwise use — real network by default — so this command talks to the
 * connector's real upstream with the developer's own credentials, resolved
 * from process.env exactly like `connector-dev.ts` and production.
 *
 * Captures two runs by default (`--runs 2`): run 1 from empty state (full
 * refresh), then run 2 immediately re-run seeded with run 1's ACTUAL
 * committed state (incremental narrowing) — the same two-run shape
 * connectors/oura/scenario.spike.test.ts proved against the real oura
 * connector. `--runs 1` captures only the full-refresh run.
 *
 * Writes a `pdpp.connector-scenario/1` (src/scenario/format.ts) JSON file to
 * `--out` or the default `runs/<connector>/<iso>-scenario.json` (runs/ is
 * gitignored — this is a local capture artifact, not a committed fixture).
 *
 * capture.evidence_class is computed MECHANICALLY from what this run actually
 * observed — never a hardcoded constant (see src/scenario/format.ts's
 * `ScenarioEvidenceClass` and this file's `computeEvidenceClass`).
 * `evidence_class: "synthetic-spike"` when (a) `--entrypoint` bypassed the
 * production connector registry, (b) every observed request stayed on
 * loopback (`provider_contact.loopback_only`), or (c) zero requests were
 * observed at all. `evidence_class: "non_loopback_contact_observed"` ONLY
 * when none of those hold — i.e. this run genuinely contacted the
 * connector's own registered entrypoint's real (non-loopback) upstream at
 * least once. (P1-2, repair wave 3A: this is deliberately NOT named
 * "derived-from-real" — that label claims a verified provider identity this
 * harness does not check; see format.ts's `ScenarioEvidenceClass` doc
 * comment.) `capture.provider_contact` carries the observed evidence this
 * classification is grounded in.
 * capture.privacy_class is "local-only": the scenario file may contain real
 * response bodies from the developer's own account and must not be
 * committed or shared without a scrub pass.
 *
 * capture.complete reflects recorder finalization honestly per the task's
 * verification-capture semantics: if ANY interaction fails to record, or
 * either subprocess run fails to reach a "succeeded" DONE, the scenario
 * (if written at all) is marked complete:false and this command exits
 * non-zero. A scenario with complete:false must not be treated as a
 * trustworthy replay fixture (see format.ts's ScenarioCapture doc comment).
 *
 * Usage:
 *   pnpm exec tsx bin/scenario-record.ts <connector> [--runs 1|2] [--out <path>]
 *     [--answer <id-or-index>=<value>]... [--answers <json-file>] [--persist-otp]
 *     [--streams <name,name,...>] [--timeout <seconds>] [--record-har]
 *
 * Example (the real developer flow — live capture against your own account):
 *   pnpm exec tsx bin/scenario-record.ts oura
 *   pnpm exec tsx bin/scenario-record.ts oura --runs 1 --out /tmp/oura-run1.json
 *   pnpm exec tsx bin/scenario-record.ts ynab --streams transactions,accounts
 *   pnpm exec tsx bin/scenario-record.ts chatgpt --record-har
 *
 * ─── `--record-har` (browser-driven connectors) ───────────────────────────
 *
 * The fetch-preload capture above (`writeRecordPreload`) patches
 * `globalThis.fetch` INSIDE the connector's Node process. A browser-driven
 * connector's traffic never touches that process's fetch/http/net — it
 * originates inside a separate Chromium the connector drives via
 * `src/browser-launch.ts` — so the fetch preload structurally cannot see it.
 * `--record-har` closes that gap at the NETWORK layer (not DOM/rrweb —
 * chosen to match this harness's existing recorded request/response shape):
 * it sets `PDPP_SCENARIO_HAR_RECORD_PATH`/`PDPP_SCENARIO_STORAGE_STATE_RECORD_PATH`
 * (browser-launch.ts) on the spawned subprocess's env for each run, which
 * `acquireBrowserForConnector` reads and turns into Playwright's `recordHar`
 * option plus a `context.storageState()` snapshot at context-close time. Off
 * by default; a normal fetch-only connector run is completely unaffected —
 * see browser-launch.ts's `AcquireIsolatedBrowserOptions.harRecording` doc
 * comment for the "byte-identical launch options when omitted" guarantee.
 *
 * A run that actually produces a usable HAR (nonzero entries) + storageState
 * gets `run.environment.network` stamped `driver: "recorded-browser"`
 * (format.ts's `ScenarioBrowserNetworkDriver`) with `har_path`/
 * `storage_state_path` written NEXT TO the scenario JSON (same directory,
 * relative filenames — `<scenario-basename>.run<N>.har` /
 * `.run<N>.storage-state.json`) and `har_entry_count` stamped from the HAR
 * this recorder actually wrote. A fetch-only connector run with
 * `--record-har` passed (harmless no-op: it never launches a browser, so it
 * never produces a HAR) — or any run where recording was requested but a
 * crash/SIGKILL left no usable HAR — keeps the TRUE `recorded-http` driver
 * instead: this recorder NEVER claims `recorded-browser` just because the
 * flag was passed (see `resolveRunEnvironment`'s doc comment). The capture
 * INSTANT is the SAME `run.clock.fixed_now` every run already stamps
 * (pre-existing, driver-neutral) — no separate/parallel clock mechanism.
 *
 * SECRET HYGIENE: browser-launch.ts's `release()` redacts the HAR in place
 * before this CLI ever reads it — Cookie/Set-Cookie/Authorization/
 * x-csrf-token/x-xsrf-token headers and HAR `cookies[]` entries (both
 * request and response sides) are stripped (name kept, value replaced), and
 * form-encoded POST bodies whose field names look like credentials
 * (password/secret/token/otp/pin) are blanked — see browser-launch.ts's
 * "HAR secret-hygiene pass" module section for the exact posture, which
 * matches (does not invent a parallel philosophy from) this file's existing
 * `isCredentialsPrompt`/`isOtpPrompt` redaction for Collection Profile
 * INTERACTION prompts. Response/request BODY CONTENT is NOT redacted (a HAR
 * body is an opaque blob with unknown shape — this harness cannot safely
 * apply per-field redaction to it the way it does for the fetch-preload's
 * structured JSON capture), and the storageState file is DELIBERATELY
 * UNREDACTED (a session cookie's value IS the credential replay needs to
 * stay logged in — see `AcquireIsolatedBrowserOptions.storageStateRecording`'s
 * doc comment). Both files are `capture.privacy_class: "local-only"`
 * territory, same as the scenario JSON itself — never committed or shared
 * without a manual scrub pass. `main()` prints exactly what was and was not
 * redacted after every `--record-har` run (`printBrowserCaptureSummary`).
 *
 * NO AUTOMATIC RE-RECORD: this flag only ever runs on an explicit human
 * invocation of this CLI. There is no timer, interval, or staleness-driven
 * re-capture anywhere in this file or in browser-launch.ts — the VCR
 * `re_record_interval` failure mode (a cassette silently re-recorded on a
 * schedule, quietly changing what a "PASS" means) has no equivalent here.
 *
 * ─── `PDPP_SCENARIO_TRANSCRIPT_DIR` (raw protocol transcript) ─────────────
 *
 * The scenario JSON keeps record HASHES, not records. A recording host that
 * classifies the run itself (counts per stream, DONE status, DETAIL_GAP and
 * STATE shape) needs the protocol messages as the connector emitted them.
 * When `PDPP_SCENARIO_TRANSCRIPT_DIR` names a directory, every stdout
 * protocol message of run N is appended to `<dir>/run<N>.jsonl` as
 * `{"at": <ms>, "message": <message>}`, INTERACTION prompts included. The
 * directory is prepared before the connector starts (created or tightened
 * to 0700) and each run's file is truncated and set 0600 at the start of
 * the run, so a rerun never appends to an old transcript. Off by default. The transcript holds record VALUES (it is
 * the connector's output, unredacted), so it is `local-only` like the
 * storageState file: never commit or share it.
 *
 * KNOWN GAP, VERIFIED UNEXERCISED: `recordHar` does not capture WebSocket/
 * EventSource/SSE frames, and a browser download's body can bypass HAR
 * capture entirely (Playwright's HAR machinery is HTTP request/response
 * only). Checked against the connector fleet as of this change: zero of the
 * 45 connectors use either surface — a documented boundary, not a defect
 * discovered by a failing capture.
 *
 * ─── `--timeout <seconds>` (inactivity watchdog) ──────────────────────────
 *
 * LIVE INCIDENT: a real scoped ynab capture ran 9m20s and died with
 * "subprocess timed out" as a stack trace. Run 1 (full refresh) fit under
 * the old fixed 300s TOTAL-DURATION kill; run 2 (incremental) was executing
 * CORRECTLY — ynab's audited pacing is ~20s/request, so a ~13-request run
 * lawfully needs ~4.5 minutes — and was SIGKILLed by the harness's own
 * arbitrary ceiling, unrelated to whether the connector was making progress.
 *
 * This CLI now watches for INACTIVITY, not total duration: the window
 * resets on every byte of child stdout/stderr, so a paced connector (which
 * emits PROGRESS/RECORD lines between requests) never trips it — only a
 * genuine hang does. Default window is 300s (same number, honest inactivity
 * semantics); `--timeout <seconds>` overrides it (must be a positive
 * integer). An INTERACTION prompt pending a human's answer at a TTY
 * suspends the watchdog entirely for as long as the human takes — see
 * `createInactivityWatchdog`'s doc comment. On fire: no stack trace, just
 * the plain verdict plus whatever this run had observed so far (per-stream
 * record counts, last message seen and how long ago) — the capture is
 * incomplete by rule.
 *
 * ─── `--streams <a,b,c>` ───────────────────────────────────────────────────
 *
 * Mirrors `bin/connector-dev.ts`'s `--streams` flag exactly — same ergonomics
 * argument (stream scoping is not a new concept; `START.scope.streams`
 * already exists), same filtering of the manifest's stream list, same
 * fail-fast on an unknown name naming the manifest's actual streams. Applied
 * BEFORE every run in this capture (run 1 and, when `--runs 2`, run 2), so
 * the whole captured scenario is scoped consistently — `expected.records`
 * naturally only has entries for the scoped streams, because the recorder
 * only ever asks the connector to touch those streams. That composes
 * correctly with `scenario-verify`'s stream-set equality check
 * (src/scenario/verify.ts's FIX 2a): replay re-sends the SAME scope this
 * recorder wrote to `run.start.scope` (verified: `scenario-verify.ts`'s
 * `streamNamesFromScenario` reads `run.start.scope` verbatim, never
 * rebuilding it from the manifest), so the expected and actual stream sets
 * being compared are both already scoped to the same subset — apples to
 * apples, not a scoped capture against a full-manifest replay expectation.
 *
 * Motivating case: a real `ynab` run took 75 minutes, dominated by one paced
 * stream (see connector-dev.ts's matching doc comment for the concrete
 * numbers) — recording a full scenario for iteration on `transactions`/
 * `accounts` alone doesn't need to pay that cost every capture.
 *

 * `--entrypoint <path>` is a dev/test-only override, mirroring
 * `bin/connector-dev.ts`'s `--entrypoint` flag: bypasses the
 * `KNOWN_CONNECTOR_NAMES` manifest-registry lookup and runs the given file
 * directly (single synthetic `items` stream), so bin/scenario-cli.test.ts
 * can drive this CLI end-to-end against a test-only fixture connector
 * without registering it as a production connector or touching the network.
 *
 * Exit code: 0 on a complete, successful two-run (or one-run) capture;
 * non-zero on any recording failure (subprocess spawn error, a run that
 * doesn't reach a succeeded DONE, or a storage failure in the preload).
 *
 * ─── Interaction answering (captured into the scenario) ──────────────────
 *
 * If the connector emits a Collection Profile INTERACTION mid-run, this CLI
 * answers it exactly the way `bin/connector-dev.ts` does — same
 * `--answer`/`--answers` flag surface, same TTY-prompt fallback via
 * `src/interaction-handler.ts`'s `handleInteraction`, same fail-loud
 * behavior on a non-TTY run with no matching answer — and records the
 * prompt/response pair into that run's `ScenarioRun.user_interactions`
 * (src/scenario/format.ts, additive). `scenario-verify` replays these
 * scripted, in order, so a captured run with an unanswered/failed
 * interaction is not something `scenario-verify` could later replay
 * successfully anyway; recording still writes the scenario (with
 * `capture.complete: false`, per the existing "run didn't reach succeeded
 * DONE" path) so the failure is visible in the artifact rather than losing
 * the whole run's evidence.
 */

import { spawn } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hashCanonicalJson } from "@pdpp/collector-runtime";
import type { InteractionResponse } from "@pdpp/connector-protocol/connector-runtime-protocol";
import { config as dotenvConfig } from "dotenv";
import {
	fileFlushOutcome,
	HAR_RECORD_PATH_ENV,
	STORAGE_STATE_RECORD_PATH_ENV,
} from "../src/browser-launch.ts";
import {
	packageRoot as PACKAGE_ROOT,
	repoRoot as REPO_ROOT,
} from "../src/connector-paths.ts";
import {
	handleInteraction,
	type InteractionMessage,
} from "../src/interaction-handler.ts";
import {
	getConnectorPaths,
	KNOWN_CONNECTOR_NAMES,
	readManifest,
} from "../src/orchestrator.ts";
import {
	type CapturedConnectorSettings,
	captureConnectorSettings,
	connectorSettingsPolicy,
} from "../src/scenario/connector-settings.ts";
import {
	emptyDetailGapsPage,
	isDetailGapsPageRequestLine,
} from "../src/scenario/detail-gaps-page.ts";
import {
	FilesystemInputError,
	readDeclaredFilesystemInput,
	resolveFilesystemInput,
} from "../src/scenario/filesystem-input.ts";
import type {
	ConnectorScenario,
	NormalizedTraceEntry,
	ScenarioEvidenceClass,
	ScenarioInteraction,
	ScenarioProviderContact,
	ScenarioRun,
	ScenarioUserInteraction,
} from "../src/scenario/format.ts";
import { SCENARIO_FORMAT } from "../src/scenario/format.ts";
import {
	analyzeRawObservations,
	appendObservationPath,
	type RawObservationRun,
	type RawObservationStreamMetadata,
	type RawObservationSummary,
} from "../src/scenario/raw-observation-analysis.ts";
import {
	type ExcludedFieldsByStream,
	projectRecordForComparison,
	readExcludedComparisonFields,
} from "../src/scenario/record-comparison-fields.ts";
import {
	POPUP_HAR_PRELOAD,
	popupCheckInHar,
} from "../src/scenario/remote-popup-har.ts";
import {
	cleanupScenarioEvidenceWorkspace,
	createScenarioEvidenceWorkspace,
	messagesToRecordsAndState,
	type ProtocolMessage,
	type ScenarioEvidenceWorkspace,
	subprocessEnv,
	writeRecordPreload,
} from "../src/scenario/subprocess-fetch-preloads.ts";
import {
	computeDeclarationDigest,
	computeSourceDigest,
} from "../src/scenario/validate.ts";
import {
	buildProtocolTrace,
	type RawTraceMessage,
} from "../src/scenario/verify.ts";
import { assertKnownMessageType } from "../src/scenario/wire-registry.ts";

const REPO_ENV_LOCAL = join(REPO_ROOT, ".env.local");
dotenvConfig({ path: REPO_ENV_LOCAL, quiet: true });

// A `.env.local` placed next to the package (rather than at the repo root this
// file actually loads from) is a silent misconfiguration: credentials never
// load, the connector asks for them interactively, and a non-TTY capture then
// stalls until the inactivity watchdog kills it minutes later. Observed live.
// Name it at startup instead, while the fix is still cheap.
if (
	!existsSync(REPO_ENV_LOCAL) &&
	existsSync(join(PACKAGE_ROOT, ".env.local"))
) {
	process.stderr.write(
		`[scenario-record] found ${join(PACKAGE_ROOT, ".env.local")} but credentials are loaded from ${REPO_ENV_LOCAL}, ` +
			`which does not exist. Move or link it there (\`ln -s <your>/.env.local ${REPO_ENV_LOCAL}\`), ` +
			"or pass credentials with --answer/--answers.\n",
	);
}

/** `bin/scenario-record.ts`'s own recorder-tool version string, stamped onto
 *  `ConnectorScenario.connector.tool_version` (src/scenario/format.ts). Bump
 *  this when the recorder's OWN capture behavior changes in a way that could
 *  affect what a scenario file means (not on every unrelated code change). */
const RECORDER_TOOL_VERSION = "scenario-record/1";

// ─── sha256 digest helpers ──────────────────────────────────────────────
//
// Digest computation is delegated to src/scenario/validate.ts's shared
// implementations (the same code scenario-verify re-hashes with), so record
// and verify can never drift on digest semantics. The wrappers here only
// add the tolerant undefined-on-missing behavior recording wants.

/**
 * sha256 (hex) of a connector manifest's JSON bytes on disk, exactly as
 * written — NOT a re-serialization, so this binds to the literal file
 * `scenario-verify` will later re-hash for drift detection.
 */
function declarationDigestFor(manifestPath: string): string | undefined {
	let digest: string | undefined;
	try {
		digest = computeDeclarationDigest(manifestPath);
	} catch {
		// Missing/unreadable manifest: a digest is evidence, not a requirement.
	}
	return digest;
}

/**
 * sha256 (hex) over the connector's source directory: sorted relative paths
 * + per-file sha256, joined into one canonical text blob and hashed. Binds
 * the replay claim to the SOURCE TREE that produced the recording (see
 * `ScenarioConnectorRef.source_digest`'s doc comment in format.ts).
 */
function sourceDigestFor(connectorDir: string): string | undefined {
	let digest: string | undefined;
	try {
		if (statSync(connectorDir).isDirectory()) {
			digest = computeSourceDigest(connectorDir);
		}
	} catch {
		// Missing directory: a digest is evidence, not a requirement.
	}
	return digest;
}

// ─── Observed provider contact (grounds evidence_class) ──────────────────

const OCTET_RE = /^\d{1,3}$/;

/** Loopback per format.ts's `ScenarioProviderContact.loopback_only` doc:
 *  hostname `localhost`, `127.0.0.0/8`, or `::1`. */
function isLoopbackHostname(hostname: string): boolean {
	if (hostname === "localhost" || hostname === "::1" || hostname === "[::1]") {
		return true;
	}
	const octets = hostname.split(".");
	return (
		octets.length === 4 &&
		octets[0] === "127" &&
		octets.every((part) => OCTET_RE.test(part))
	);
}

/**
 * Computes `ScenarioProviderContact` mechanically from every interaction
 * actually recorded across ALL runs in this capture — the evidence
 * `evidence_class` is grounded in (see this function's caller and
 * `computeEvidenceClass`) — PLUS every HAR entry from `browserCaptures`
 * (recorded-browser runs; see `extractHarAuthorities`'s doc comment for why
 * this half is needed: a browser run's traffic never appears in
 * `interactions`, so without it a complete, real browser capture reported
 * zero observed requests). `authorities` is every distinct request origin
 * observed across BOTH sources; `loopback_only` is true only when EVERY
 * observed origin resolved to loopback (an empty authority set is vacuously
 * NOT loopback_only — see `computeEvidenceClass`'s separate
 * `observed_requests === 0` branch for that case instead, so the two
 * conditions stay independently legible).
 */
function computeProviderContact(
	interactions: readonly ScenarioInteraction[],
	browserCaptures: readonly BrowserCaptureArtifact[],
): ScenarioProviderContact {
	const authorities = new Set<string>();
	for (const interaction of interactions) {
		authorities.add(interaction.request.origin);
	}
	let browserRequestCount = 0;
	for (const capture of browserCaptures) {
		browserRequestCount += capture.harEntryCount;
		for (const authority of extractHarAuthorities(capture.harPath)) {
			authorities.add(authority);
		}
	}
	const authorityList = [...authorities].sort((a, b) => a.localeCompare(b));
	const loopbackOnly =
		authorityList.length > 0 &&
		authorityList.every((authority) => {
			try {
				return isLoopbackHostname(new URL(authority).hostname);
			} catch {
				return false;
			}
		});
	const completedRequests = interactions.length + browserRequestCount;
	const observed = completedRequests > 0;
	return {
		authorities: authorityList,
		completed_requests: completedRequests,
		loopback_only: loopbackOnly,
		observed,
		// FIX 3 (non-loopback honesty): names exactly what this mechanical
		// observation proves — a completed request to a non-loopback authority
		// — and nothing more (see `ScenarioProviderContact.basis`'s doc
		// comment). Only set when there IS non-loopback contact to name; a
		// vacuous or loopback-only capture has no such basis to claim.
		...(observed && !loopbackOnly
			? { basis: "non_loopback_contact_observed" as const }
			: {}),
	};
}

/**
 * Mechanically assigns `evidence_class` — NEVER a constant (per this
 * repair's task brief). `synthetic-spike` when ANY of:
 *   (a) an entrypoint override flag was used (`--entrypoint` bypasses the
 *       production manifest registry — see this file's module docstring —
 *       so there is no bound production connector this capture could be
 *       "real" evidence for);
 *   (b) `provider_contact.loopback_only` (every observed request stayed on
 *       loopback — a real upstream was never actually contacted); or
 *   (c) zero observed requests (`completed_requests === 0` — nothing was
 *       observed at all, so there's no real-contact evidence to derive from).
 * `non_loopback_contact_observed` ONLY otherwise: at least one completed
 * request, to at least one non-loopback authority, against the connector's
 * own registered entrypoint.
 *
 * P1-2 (repair wave 3A): this used to return the stronger `derived-from-real`
 * label here. That label is a provenance-and-authenticity claim this harness
 * does not verify — no authority allowlist, no provider identity check,
 * nothing beyond the mechanical observation this function actually makes.
 * `non_loopback_contact_observed` is the honest name for that observation;
 * see format.ts's `ScenarioEvidenceClass` doc comment for the full
 * rationale ("a disclaimer beside an overstrong enum does not make the label
 * safe" — third independent review, P1-2). `derived-from-real` remains
 * parse-tolerated on scenarios captured by an older recorder, but this
 * function must never mint it again.
 */
function computeEvidenceClass(
	usedEntrypointOverride: boolean,
	providerContact: ScenarioProviderContact,
): ScenarioEvidenceClass {
	if (
		usedEntrypointOverride ||
		providerContact.loopback_only ||
		providerContact.completed_requests === 0
	) {
		return "synthetic-spike";
	}
	return "non_loopback_contact_observed";
}

function evidenceClassReason(
	usedEntrypointOverride: boolean,
	providerContact: ScenarioProviderContact,
): string {
	if (usedEntrypointOverride) {
		return "an --entrypoint override was used (bypasses the production connector registry)";
	}
	if (providerContact.completed_requests === 0) {
		return "zero requests were observed across the capture";
	}
	if (providerContact.loopback_only) {
		return `every observed request stayed on loopback (${providerContact.authorities.join(", ") || "no authorities"})`;
	}
	return `observed ${String(providerContact.completed_requests)} request(s) against non-loopback authorit${
		providerContact.authorities.length === 1 ? "y" : "ies"
	} (${providerContact.authorities.join(", ")})`;
}

// ─── Inactivity watchdog ────────────────────────────────────────────────
//
// LIVE INCIDENT: a real scoped ynab capture ran 9m20s and died with
// "subprocess timed out" as a FATAL stack trace. Run 1 (full refresh) fit
// under the old fixed 300s TOTAL-DURATION kill; run 2 (incremental) was
// executing CORRECTLY — ynab's audited pacing is ~20s/request, so a
// ~13-request run lawfully needs ~4.5 minutes — and was SIGKILLed by the
// harness's arbitrary total-duration ceiling, which has no relationship to
// how long a lawfully paced connector run actually needs.
//
// Fix: an INACTIVITY watchdog, not a total-duration one. The timer resets on
// every child stdout/stderr data chunk, so a paced connector (which emits
// PROGRESS/RECORD lines between requests) never trips it — only a genuine
// hang (no output at all for the whole window) does. Default window is
// still 300s (the same number the old fixed timeout used, but now with
// honest inactivity semantics instead of a total-duration ceiling);
// `--timeout <seconds>` overrides it.

const DEFAULT_INACTIVITY_WINDOW_SECONDS = 300;

/**
 * FIX 2 — partial evidence for a watchdog verdict: per-stream RECORD counts
 * (from the messages array actually observed this run) plus the last
 * message's type/label and how long ago it arrived. Shared shape between
 * the record and verify CLIs' watchdog verdicts (duplicated per-file, same
 * as the rest of this package's record/verify pairs — see e.g.
 * `handleParsedLine`'s doc comment on why these two files don't share a
 * runtime module).
 */
interface PartialCaptureEvidence {
	lastMessage?: { agoMs: number; label: string; type: string };
	streamRecordCounts: Record<string, number>;
}

/** Human-readable label for one message — RECORD/STATE/PROGRESS name the
 *  stream they belong to; PROGRESS additionally carries a `message` string;
 *  DONE/INTERACTION are self-describing by type alone. Mirrors what
 *  `EmittedMessage` (connector-runtime-protocol.ts) actually puts on each
 *  variant — see this file's `ProtocolMessage` import doc comment for why
 *  these fields are read off the raw parsed JSON rather than a narrower
 *  type. */
function labelForMessage(msg: ProtocolMessage): string {
	const raw = msg as unknown as {
		message?: unknown;
		stream?: unknown;
		type: string;
	};
	const parts: string[] = [raw.type];
	if (typeof raw.stream === "string") {
		parts.push(`stream=${raw.stream}`);
	}
	if (typeof raw.message === "string") {
		parts.push(JSON.stringify(raw.message));
	}
	return parts.join(" ");
}

/** Builds FIX 2's partial-evidence summary from whatever messages this run's
 *  subprocess had emitted before the watchdog fired. */
function buildPartialCaptureEvidence(
	messages: readonly ProtocolMessage[],
	lastMessageSeenAt: { at: number; label: string; type: string } | undefined,
	firedAt: number,
): PartialCaptureEvidence {
	const streamRecordCounts: Record<string, number> = {};
	for (const msg of messages) {
		const raw = msg as unknown as { stream?: unknown; type: string };
		if (raw.type === "RECORD" && typeof raw.stream === "string") {
			streamRecordCounts[raw.stream] =
				(streamRecordCounts[raw.stream] ?? 0) + 1;
		}
	}
	return {
		streamRecordCounts,
		...(lastMessageSeenAt === undefined
			? {}
			: {
					lastMessage: {
						type: lastMessageSeenAt.type,
						label: lastMessageSeenAt.label,
						agoMs: firedAt - lastMessageSeenAt.at,
					},
				}),
	};
}

/** Renders FIX 2's plain, no-stack-trace watchdog verdict — the observed
 *  per-stream counts, the last message seen and how long ago, and the
 *  "incomplete by rule" line. Shared render shape the two CLIs both use
 *  (duplicated per-file, see `PartialCaptureEvidence`'s doc comment). */
function renderPartialCaptureEvidence(
	evidence: PartialCaptureEvidence,
): string {
	const lines: string[] = [];
	const streamNames = Object.keys(evidence.streamRecordCounts).sort((a, b) =>
		a.localeCompare(b),
	);
	if (streamNames.length > 0) {
		lines.push(
			`observed so far: ${streamNames.map((name) => `${name}=${String(evidence.streamRecordCounts[name])} record(s)`).join(", ")}`,
		);
	} else {
		lines.push("observed so far: no records emitted on any stream");
	}
	if (evidence.lastMessage) {
		lines.push(
			`last message seen: ${evidence.lastMessage.label} (${String(Math.round(evidence.lastMessage.agoMs / 1000))}s ago)`,
		);
	} else {
		lines.push(
			"last message seen: (none — no output observed before the watchdog fired)",
		);
	}
	lines.push("capture is incomplete by rule (killed mid-run)");
	return lines.join("\n");
}

/** Thrown by `createInactivityWatchdog` when its window elapses with no
 *  observed activity. Caught specially in `main().catch()` (mirrors
 *  `bin/scenario-verify.ts`'s `ScenarioValidationError` plain-verdict
 *  pattern) so an inactivity kill prints a plain, evidence-bearing verdict —
 *  never a stack trace — since a killed-for-hanging subprocess is a
 *  diagnosed verdict, not a crash in this CLI's own code. */
export class WatchdogTimeoutError extends Error {
	readonly evidence: PartialCaptureEvidence;
	readonly windowSeconds: number;

	constructor(
		windowSeconds: number,
		observed: {
			lastMessageSeenAt?: { at: number; label: string; type: string };
			messages: readonly ProtocolMessage[];
		},
	) {
		const evidence = buildPartialCaptureEvidence(
			observed.messages,
			observed.lastMessageSeenAt,
			Date.now(),
		);
		super(
			`[scenario-record] subprocess inactive for ${String(windowSeconds)}s - killed (window: --timeout ${String(windowSeconds)})\n${renderPartialCaptureEvidence(evidence)}`,
		);
		this.name = "WatchdogTimeoutError";
		this.windowSeconds = windowSeconds;
		this.evidence = evidence;
	}
}

/**
 * Passes connector diagnostic lines (`[<source>-diagnostic] ...`, see
 * src/connector-diagnostic.ts) through to this CLI's stderr as they arrive.
 * The rest of the child's stderr is still only kept for the failure reason,
 * so a run that is killed or times out before DONE used to lose the very
 * lines that say where it stopped. Diagnostics are bounded and non-secret by
 * contract, so printing them live is safe.
 *
 * Returns a function to call with each stderr chunk; partial lines are held
 * until their newline arrives.
 */
export function createDiagnosticForwarder(
	write: (line: string) => void,
): (chunk: string) => void {
	let pending = "";
	return (chunk) => {
		pending += chunk;
		let newline = pending.indexOf("\n");
		while (newline >= 0) {
			const line = pending.slice(0, newline);
			if (/^\[[a-z0-9_]+-diagnostic\] /.test(line)) {
				write(line);
			}
			pending = pending.slice(newline + 1);
			newline = pending.indexOf("\n");
		}
	};
}

/**
 * Pure inactivity-timer core, extracted so its suspend/resume semantics are
 * independently unit-testable without spawning a real subprocess or a real
 * TTY (see bin/scenario-cli.test.ts's suspend/resume unit tests — an
 * INTERACTION prompt genuinely waiting on a human at a TTY is not a hang,
 * and the harness has no way to drive a real TTY prompt in an automated
 * test, so that half of the behavior is proven here instead).
 *
 * `touch()` resets the window (call on every child stdout/stderr data
 * chunk). `suspend()` cancels the pending timer without firing it (call the
 * moment an INTERACTION line is read off stdout, before this CLI starts
 * waiting on a human). `resume()` restarts a fresh full-window timer (call
 * once the INTERACTION_RESPONSE has been written back to the child's
 * stdin). `dispose()` cancels any pending timer permanently (call once the
 * child's "close"/"error" event fires, mirroring the existing
 * `clearTimeout(timer)` calls this replaces).
 *
 * Injectable `schedule`/`cancel` (defaulting to the real `setTimeout`/
 * `clearTimeout`) let tests drive suspend/resume logic deterministically
 * without waiting on real wall-clock timers.
 */
export function createInactivityWatchdog(
	windowMs: number,
	onTimeout: () => void,
	timerFns: {
		cancel: (handle: NodeJS.Timeout) => void;
		schedule: (fn: () => void, ms: number) => NodeJS.Timeout;
	} = {
		schedule: setTimeout,
		cancel: clearTimeout,
	},
): {
	dispose: () => void;
	resume: () => void;
	suspend: () => void;
	touch: () => void;
} {
	let handle: NodeJS.Timeout | undefined;
	let suspended = false;
	// Set once by `dispose()` and never unset — a disposed watchdog is
	// permanently inert. Without this, a `touch()` arriving after `dispose()`
	// (e.g. a stray child "data" event ordered after "close"/"error" in the
	// event loop) would silently re-arm a timer that could fire `onTimeout`
	// (kill + reject) against an already-exited subprocess.
	let disposed = false;

	const arm = (): void => {
		if (handle !== undefined) {
			timerFns.cancel(handle);
		}
		handle = timerFns.schedule(onTimeout, windowMs);
	};

	arm();

	return {
		touch: () => {
			if (!(suspended || disposed)) {
				arm();
			}
		},
		suspend: () => {
			suspended = true;
			if (handle !== undefined) {
				timerFns.cancel(handle);
				handle = undefined;
			}
		},
		resume: () => {
			suspended = false;
			if (!disposed) {
				arm();
			}
		},
		dispose: () => {
			disposed = true;
			if (handle !== undefined) {
				timerFns.cancel(handle);
				handle = undefined;
			}
		},
	};
}

interface ManifestStream {
	name: string;
	[extra: string]: unknown;
}

function manifestObject(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/** Collection bounds for declared schema paths. Manifest schemas are
 *  author-controlled and unbounded, so collection is iterative and capped;
 *  fields past a bound fall into the advisory's generic bucket. */
const MAX_SCHEMA_PATH_DEPTH = 32;
const MAX_SCHEMA_PATHS = 2000;
/** Total schema frames scheduled, including the root. Bound enqueueing, not
 *  just popping: a wide `allOf` must not allocate an unbounded pending stack. */
const MAX_SCHEMA_NODES = 4096;
/** Bound pointer parsing/decoding and ref bookkeeping before copying strings. */
const MAX_SCHEMA_REF_LENGTH = 65_536;

/** Keywords that can contribute instance fields this collector cannot name
 *  without a general JSON Schema engine. Their presence makes the metadata
 *  honestly bounded instead of silently incomplete. The dynamic refs are
 *  listed because they resolve to targets this collector does not follow. */
const UNSUPPORTED_SCHEMA_KEYWORDS = [
	"oneOf",
	"anyOf",
	"not",
	"if",
	"then",
	"else",
	"patternProperties",
	"dependentSchemas",
	"dependencies",
	"$dynamicRef",
	"$recursiveRef",
] as const;

/** Whether a schema node can add instance fields this collector cannot name
 *  exactly. Object-valued `additionalProperties` and `unevaluatedProperties`
 *  can; their boolean forms add no named fields. */
function hasUnsupportedSchemaShape(node: Record<string, unknown>): boolean {
	const hasListedKeyword = UNSUPPORTED_SCHEMA_KEYWORDS.some((keyword) =>
		Object.hasOwn(node, keyword),
	);
	return (
		hasListedKeyword ||
		manifestObject(node.additionalProperties) !== undefined ||
		manifestObject(node.unevaluatedProperties) !== undefined
	);
}

/** A subschema that declares its own base URI (`$id`, or a draft-04 `id`
 *  string) resolves its `$ref`s against that base, which this collector does
 *  not model. The root document is exempt; see `declaredSchemaPaths`. */
function declaresNestedBaseUri(node: Record<string, unknown>): boolean {
	return Object.hasOwn(node, "$id") || typeof node.id === "string";
}

/** Resolve a same-document JSON Pointer fragment against the ORIGINAL schema
 *  root using own properties only. External refs and malformed pointers
 *  return undefined; nothing is fetched or inferred. */
function resolveLocalSchemaRef(
	root: unknown,
	ref: string,
): unknown | undefined {
	if (ref === "#") {
		return root;
	}
	if (!ref.startsWith("#") || ref.length > MAX_SCHEMA_REF_LENGTH) {
		return undefined;
	}
	// URI decoding precedes pointer splitting: encoded slashes are separators,
	// while ~1 denotes a slash within a token. Never percent-decode tokens again.
	let pointer: string;
	try {
		pointer = decodeURIComponent(ref.slice(1));
	} catch {
		return undefined;
	}
	if (!pointer.startsWith("/")) {
		return undefined;
	}
	let current = root;
	for (const token of pointer.slice(1).split("/")) {
		const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
		if (typeof current !== "object" || current === null) {
			return undefined;
		}
		const ancestor = manifestObject(current);
		if (
			current !== root &&
			ancestor !== undefined &&
			declaresNestedBaseUri(ancestor)
		) {
			// A pointer can skip straight into a descendant without visiting
			// its resource root as a schema frame. Do not cross that boundary.
			return undefined;
		}
		if (!Object.hasOwn(current, key)) {
			return undefined;
		}
		current = (current as Record<string, unknown>)[key];
	}
	return current;
}

/** Whether a schema the traversal will not enter can hide declared fields.
 *  It applies the traversal's own shape tests before the depth return, so a
 *  node at the bound is never passed over for a keyword the traversal flags.
 *  Any `properties`, `allOf`, or `$ref` counts, because this check does not
 *  resolve refs. */
function hidesDeclaredFields(value: unknown): boolean {
	const node = manifestObject(value);
	return (
		node !== undefined &&
		(declaresNestedBaseUri(node) ||
			hasUnsupportedSchemaShape(node) ||
			Object.hasOwn(node, "properties") ||
			Object.hasOwn(node, "allOf") ||
			Object.hasOwn(node, "$ref"))
	);
}

/** Schema properties use the same RFC 6901 paths as raw observation traversal.
 *  `allOf` subschemas and same-document `$ref`s apply to the same instance,
 *  so they are followed at the same prefix; unsafe or unsupported schema
 *  shapes set `bounded` instead of guessing field names. A subschema with its
 *  own base URI is not entered, so nothing beneath it is named. */
function declaredSchemaPaths(schema: unknown): {
	bounded: boolean;
	paths: string[];
} {
	const paths: string[] = [];
	const seen = new Set<string>();
	let bounded = false;
	let scheduled = 1;
	const activeRefs = new Set<string>();
	const completedRefs = new Set<string>();
	type SchemaFrame = { depth: number; prefix: string; schema: unknown };
	type Frame = SchemaFrame | { exitedRef: string };
	const pending: Frame[] = [{ depth: 0, prefix: "", schema }];
	const schedule = (frame: SchemaFrame): boolean => {
		if (scheduled >= MAX_SCHEMA_NODES) {
			bounded = true;
			return false;
		}
		scheduled += 1;
		pending.push(frame);
		return true;
	};
	while (pending.length > 0) {
		const frame = pending.pop();
		if (frame === undefined) {
			break;
		}
		if ("exitedRef" in frame) {
			activeRefs.delete(frame.exitedRef);
			completedRefs.add(frame.exitedRef);
			continue;
		}
		const node = manifestObject(frame.schema);
		if (node === undefined) {
			continue;
		}
		if (node !== schema && declaresNestedBaseUri(node)) {
			// Refs under this subschema would resolve against its own base URI,
			// which is not modeled, so name nothing beneath it.
			bounded = true;
			continue;
		}
		if (hasUnsupportedSchemaShape(node)) {
			bounded = true;
		}

		if (Object.hasOwn(node, "$ref")) {
			const ref = node.$ref;
			if (typeof ref !== "string" || ref.length > MAX_SCHEMA_REF_LENGTH) {
				bounded = true;
			} else {
				const visitKey = `${frame.prefix}\u0000${ref}`;
				if (activeRefs.has(visitKey)) {
					// A ref cycle at the same instance prefix.
					bounded = true;
				} else if (!completedRefs.has(visitKey)) {
					const resolved = resolveLocalSchemaRef(schema, ref);
					if (resolved === undefined) {
						bounded = true;
					} else {
						// Reserve a schema slot before adding its exit marker. There
						// can be at most one exit marker per admitted schema frame.
						if (scheduled >= MAX_SCHEMA_NODES) {
							bounded = true;
						} else {
							activeRefs.add(visitKey);
							pending.push({ exitedRef: visitKey });
							schedule({
								depth: frame.depth,
								prefix: frame.prefix,
								schema: resolved,
							});
						}
					}
				}
			}
			// Direct siblings still apply; they are collected below.
		}

		if (Object.hasOwn(node, "allOf")) {
			if (Array.isArray(node.allOf)) {
				for (const subSchema of node.allOf) {
					if (
						!schedule({
							depth: frame.depth,
							prefix: frame.prefix,
							schema: subSchema,
						})
					) {
						break;
					}
				}
			} else {
				bounded = true;
			}
		}

		const properties = manifestObject(node.properties);
		if (properties === undefined) {
			if (Object.hasOwn(node, "properties")) {
				bounded = true;
			}
			continue;
		}
		for (const name in properties) {
			if (!Object.hasOwn(properties, name)) {
				continue;
			}
			if (paths.length >= MAX_SCHEMA_PATHS) {
				return { bounded: true, paths };
			}
			const path = appendObservationPath(frame.prefix, name);
			if (!seen.has(path)) {
				seen.add(path);
				paths.push(path);
			}
			if (frame.depth + 1 < MAX_SCHEMA_PATH_DEPTH) {
				schedule({
					depth: frame.depth + 1,
					prefix: path,
					schema: properties[name],
				});
			} else if (hidesDeclaredFields(properties[name])) {
				bounded = true;
			}
		}
	}
	return { bounded, paths };
}

function rawObservationMetadata(
	streams: readonly ManifestStream[],
	excludedFields: ExcludedFieldsByStream,
): RawObservationStreamMetadata[] {
	return streams.map((stream) => {
		const primaryKey = stream.primary_key;
		const excluded = excludedFields.get(stream.name);
		const { bounded, paths } = declaredSchemaPaths(stream.schema);
		return {
			name: stream.name,
			safeFieldPaths: paths,
			...(bounded ? { schemaPathsBounded: true } : {}),
			...(Array.isArray(primaryKey)
				? {
						primaryKey: primaryKey.filter(
							(field): field is string => typeof field === "string",
						),
					}
				: {}),
			...(excluded === undefined ? {} : { excludedFields: excluded }),
		};
	});
}

export interface CliArgs {
	/** Raw `--answer <id-or-index>=<value>` entries, in the order given. */
	answers: string[];
	/** Path to a `--answers <json-file>` map (`{ [idOrIndex]: value }`). */
	answersFile?: string;
	connector: string;
	entrypoint?: string;
	out?: string;
	/** P2-1: `--persist-otp` — opts an `otp`-kind interaction response INTO
	 *  verbatim persistence (the pre-repair unconditional default). Off by
	 *  default: an OTP response is now redacted exactly like a credentials
	 *  response unless this is explicitly set. See
	 *  `bin/scenario-record.ts`'s `toScenarioUserInteraction`/`isOtpPrompt` doc
	 *  comments and format.ts's `ScenarioUserInteraction` doc comment. */
	persistOtp: boolean;
	/** `--record-har` — opt-in browser-driven capture (see this file's
	 *  "Browser-driven HAR capture" section). OFF by default: a normal
	 *  (fetch-preload-only) recording run never touches
	 *  `PDPP_SCENARIO_HAR_RECORD_PATH`/`PDPP_SCENARIO_STORAGE_STATE_RECORD_PATH`
	 *  and produces no `.har`/`.storage-state.json` sibling files. */
	recordHar: boolean;
	runs: 1 | 2;
	/** `--streams a,b,c` — mirrors `bin/connector-dev.ts`'s `--streams`
	 *  exactly; see this file's module docstring. */
	streams?: string[];
	/** `--timeout <seconds>` — overrides `DEFAULT_INACTIVITY_WINDOW_SECONDS`
	 *  for the inactivity watchdog (see this file's "Inactivity watchdog"
	 *  section). Must be a positive integer. */
	timeoutSeconds: number;
}

function usageAndExit(code: number): never {
	process.stderr.write(
		"Usage: scenario-record <connector> [--runs 1|2] [--out <path>] [--answer <id-or-index>=<value>] " +
			"[--answers <json-file>] [--persist-otp] [--streams <name,name,...>] [--timeout <seconds>] [--record-har]\n",
	);
	process.stderr.write(
		`Known connectors: ${KNOWN_CONNECTOR_NAMES.join(", ")}\n`,
	);
	process.exit(code);
}

interface MutableArgs {
	answers: string[];
	answersFile: string | undefined;
	connector: string | undefined;
	entrypoint: string | undefined;
	out: string | undefined;
	persistOtp: boolean;
	recordHar: boolean;
	runs: 1 | 2;
	streams: string[] | undefined;
	timeoutSeconds: number;
}

/** Consumes `--out <value>` / `--entrypoint <value>` / `--answers <value>` at
 *  `argv[i]`, mutating `into[field]`. Returns the next index to resume
 *  parsing from. */
function consumeValueFlag(
	argv: readonly string[],
	i: number,
	into: MutableArgs,
	field: "entrypoint" | "out" | "answersFile",
): number {
	const value = argv[i];
	if (!value) {
		usageAndExit(2);
	}
	into[field] = value;
	return i + 1;
}

function consumeAnswerFlag(
	argv: readonly string[],
	i: number,
	into: MutableArgs,
): number {
	const value = argv[i];
	if (!value?.includes("=")) {
		process.stderr.write("--answer requires <id-or-index>=<value>\n");
		usageAndExit(2);
	}
	into.answers.push(value);
	return i + 1;
}

/** Consumes `--streams <name,name,...>` at `argv[i]` — mirrors
 *  `bin/connector-dev.ts`'s `consumeStreamsFlag` exactly. */
function consumeStreamsFlag(
	argv: readonly string[],
	i: number,
	into: MutableArgs,
): number {
	const value = argv[i];
	if (!value) {
		usageAndExit(2);
	}
	into.streams = value
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
	return i + 1;
}

function consumeRunsFlag(
	argv: readonly string[],
	i: number,
	into: MutableArgs,
): number {
	const value = argv[i];
	if (value !== "1" && value !== "2") {
		process.stderr.write("--runs must be 1 or 2\n");
		usageAndExit(2);
	}
	into.runs = value === "1" ? 1 : 2;
	return i + 1;
}

const POSITIVE_INTEGER_RE = /^\d+$/;
const JSON_EXTENSION_RE = /\.json$/;

/** Consumes `--timeout <seconds>` at `argv[i]` — must be a positive integer
 *  (the inactivity watchdog window in seconds; see this file's "Inactivity
 *  watchdog" section). */
function consumeTimeoutFlag(
	argv: readonly string[],
	i: number,
	into: MutableArgs,
): number {
	const value = argv[i];
	const parsed = value === undefined ? Number.NaN : Number(value);
	if (
		!(
			value &&
			POSITIVE_INTEGER_RE.test(value) &&
			Number.isInteger(parsed) &&
			parsed > 0
		)
	) {
		process.stderr.write("--timeout must be a positive integer (seconds)\n");
		usageAndExit(2);
	}
	into.timeoutSeconds = parsed;
	return i + 1;
}

/**
 * Dispatches one `argv[i - 1]` value-only flag (`--out`, `--entrypoint`,
 * `--answers`, `--answer`, `--runs`, `--streams`, `--timeout`) to its
 * consumer, mutating `into` and returning the next index to resume parsing
 * from. Returns `undefined` for any arg this dispatcher doesn't own —
 * `parseArgs` then falls through to the boolean-flag/positional/usage-exit
 * handling.
 *
 * A lookup table (rather than an if-chain ending in a bare `return;`/`return
 * undefined;`) sidesteps a known conflict between this package's biome
 * config (`noUselessUndefined`, which strips a trailing `return undefined;`)
 * and tsconfig's `noImplicitReturns` (which then rejects the resulting bare
 * `return;` on a function typed to return `number | undefined`) — mirrors
 * `bin/connector-dev.ts`'s `dispatchValueFlag`/`VALUE_FLAG_CONSUMERS`
 * exactly; see that file's doc comment for the full rationale (and
 * `bin/scenario-verify.ts`'s `firstInteractionPromptMismatch` for the same
 * tension resolved with a `??`-chain, used there because that function is a
 * pure computation rather than a side-effecting consumer). Split out of
 * `parseArgs` purely to stay under this package's cognitive-complexity lint
 * ceiling — behavior is unchanged from the fully inline if-chain version. */
const VALUE_FLAG_CONSUMERS: Record<
	string,
	(argv: readonly string[], i: number, into: MutableArgs) => number
> = {
	"--out": (argv, i, into) => consumeValueFlag(argv, i, into, "out"),
	"--entrypoint": (argv, i, into) =>
		consumeValueFlag(argv, i, into, "entrypoint"),
	"--answers": (argv, i, into) =>
		consumeValueFlag(argv, i, into, "answersFile"),
	"--answer": consumeAnswerFlag,
	"--runs": consumeRunsFlag,
	"--streams": consumeStreamsFlag,
	"--timeout": consumeTimeoutFlag,
};

function dispatchValueFlag(
	arg: string,
	argv: readonly string[],
	i: number,
	into: MutableArgs,
): number | undefined {
	return VALUE_FLAG_CONSUMERS[arg]?.(argv, i, into);
}

export function parseArgs(argv: readonly string[]): CliArgs {
	const parsed: MutableArgs = {
		connector: undefined,
		out: undefined,
		entrypoint: undefined,
		runs: 2,
		answers: [],
		answersFile: undefined,
		persistOtp: false,
		recordHar: false,
		streams: undefined,
		timeoutSeconds: DEFAULT_INACTIVITY_WINDOW_SECONDS,
	};
	let i = 0;
	while (i < argv.length) {
		const arg = argv[i];
		i += 1;
		if (arg) {
			const nextIndex = dispatchValueFlag(arg, argv, i, parsed);
			if (nextIndex !== undefined) {
				i = nextIndex;
				continue;
			}
		}
		if (arg === "--persist-otp") {
			parsed.persistOtp = true;
			// Justification requirement (P2-1): verbatim OTP persistence is an
			// explicit, printed opt-in decision the caller must own — never a
			// silent flag flip. Printed immediately at parse time so it appears
			// even if the run later fails before reaching any summary output.
			process.stdout.write(
				"persisting OTP verbatim: caller asserts single-use/expired semantics for this provider\n",
			);
			continue;
		}
		if (arg === "--record-har") {
			parsed.recordHar = true;
			continue;
		}
		if (arg && !arg.startsWith("--") && !parsed.connector) {
			parsed.connector = arg;
			continue;
		}
		usageAndExit(2);
	}
	if (!parsed.connector) {
		usageAndExit(2);
	}
	return {
		connector: parsed.connector,
		runs: parsed.runs,
		answers: parsed.answers,
		persistOtp: parsed.persistOtp,
		recordHar: parsed.recordHar,
		timeoutSeconds: parsed.timeoutSeconds,
		...(parsed.out ? { out: parsed.out } : {}),
		...(parsed.entrypoint ? { entrypoint: parsed.entrypoint } : {}),
		...(parsed.answersFile ? { answersFile: parsed.answersFile } : {}),
		...(parsed.streams ? { streams: parsed.streams } : {}),
	};
}

/** Parses `--answer <id-or-index>=<value>` entries into a map, keyed by the
 *  literal id-or-index text — mirrors `bin/connector-dev.ts`'s
 *  `parseAnswerFlags`. Only the FIRST `=` splits key from value. */
export function parseAnswerFlags(
	rawAnswers: readonly string[],
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const raw of rawAnswers) {
		const eq = raw.indexOf("=");
		if (eq === -1) {
			continue;
		}
		out[raw.slice(0, eq)] = raw.slice(eq + 1);
	}
	return out;
}

/** Loads `--answers <json-file>` — mirrors `bin/connector-dev.ts`'s
 *  `loadAnswersFile`. */
export function loadAnswersFile(path: string): Record<string, string> {
	const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (typeof value === "string") {
			out[key] = value;
		}
	}
	return out;
}

/** Mirrors `bin/connector-dev.ts`'s `resolvePreAnsweredValue`: matches by
 *  request_id first, then by 0-based arrival index. */
export function resolvePreAnsweredValue(
	answers: Record<string, string>,
	requestId: string,
	arrivalIndex: number,
): string | undefined {
	if (requestId in answers) {
		return answers[requestId];
	}
	const indexKey = String(arrivalIndex);
	return indexKey in answers ? answers[indexKey] : undefined;
}

export function defaultOutPath(connector: string, isoStamp: string): string {
	const safeStamp = isoStamp.replace(/:/g, "-");
	return join(PACKAGE_ROOT, "runs", connector, `${safeStamp}-scenario.json`);
}

interface ResolvedConnector {
	/** Set only for a registry-resolved connector (never for `--entrypoint`) —
	 *  the directory `source_digest` hashes. */
	connectorDir?: string;
	connectorPath: string;
	/** Set only for a registry-resolved connector — the file
	 *  `declaration_digest` hashes. Absent for `--entrypoint`: there is no
	 *  bound production manifest to hash a dev/test fixture path against. */
	manifestPath?: string;
	streams: readonly ManifestStream[];
	/** True when `--entrypoint` bypassed the production registry lookup —
	 *  feeds `computeEvidenceClass`'s condition (a). */
	usedEntrypointOverride: boolean;
}

/**
 * Filters `allStreams` down to `--streams`' named subset — mirrors
 * `bin/connector-dev.ts`'s `filterStreamsByName` exactly (ergonomics over
 * the existing `START.scope.streams` subset mechanism, not a new concept;
 * see that function's doc comment and this file's module docstring). An
 * unknown name throws with the manifest's actual stream names, failing
 * before any subprocess spawns.
 */
export function filterStreamsByName(
	allStreams: readonly ManifestStream[],
	names: readonly string[],
): readonly ManifestStream[] {
	const known = new Set(allStreams.map((s) => s.name));
	const unknown = names.filter((name) => !known.has(name));
	if (unknown.length > 0) {
		throw new Error(
			`--streams named unknown stream(s): ${unknown.join(", ")}. ` +
				`Available streams: ${allStreams.map((s) => s.name).join(", ") || "(none declared)"}`,
		);
	}
	const wanted = new Set(names);
	return allStreams.filter((s) => wanted.has(s.name));
}

/**
 * `--entrypoint` mode's synthetic stream list — mirrors
 * `bin/connector-dev.ts`'s `ENTRYPOINT_MODE_STREAMS` exactly, including the
 * same reason for listing more than one name (lets a test exercise
 * `--streams` filtering through this CLI without a registered connector).
 */
const ENTRYPOINT_MODE_STREAMS: readonly ManifestStream[] = [
	{ name: "items" },
	{ name: "extras" },
];

/**
 * Resolve the connector entrypoint and the streams to put on START.scope,
 * the same lookup `bin/connector-dev.ts`'s `resolveConnector` performs.
 * `--entrypoint` (dev/test-only) bypasses the registry.
 *
 * `args.streams` (from `--streams`), when present, filters whichever stream
 * list was resolved down to the named subset — applied uniformly regardless
 * of source, mirroring `bin/connector-dev.ts`'s `resolveConnector`.
 */
function resolveConnector(args: CliArgs): ResolvedConnector {
	const resolved = ((): ResolvedConnector => {
		if (args.entrypoint) {
			return {
				connectorPath: args.entrypoint,
				streams: ENTRYPOINT_MODE_STREAMS,
				usedEntrypointOverride: true,
			};
		}
		if (!KNOWN_CONNECTOR_NAMES.includes(args.connector)) {
			process.stderr.write(`Unknown connector: ${args.connector}\n`);
			usageAndExit(2);
		}
		const manifest = readManifest(args.connector);
		const { connectorPath, manifestPath } = getConnectorPaths(args.connector);
		return {
			connectorPath,
			streams: (manifest.streams ?? []) as ManifestStream[],
			usedEntrypointOverride: false,
			manifestPath,
			connectorDir: dirname(connectorPath),
		};
	})();
	if (!args.streams) {
		return resolved;
	}
	return {
		...resolved,
		streams: filterStreamsByName(resolved.streams, args.streams),
	};
}

/**
 * Mirrors `bin/connector-dev.ts`'s `ProtocolViolationReason` — see that
 * type's doc comment for the full rationale. A recorded run's DONE(succeeded)
 * is not, by itself, proof the subprocess actually finished honestly: a
 * nonzero exit or exit-by-signal after a succeeded DONE, more than one DONE,
 * or any protocol message after the first DONE, all make the run a FAILURE
 * regardless of what the DONE itself claimed. A capture built from such a run
 * must not be trusted as a replay fixture, so `recordOneRun` folds this into
 * the same `ok: false` failure path as every other recording failure.
 */
export type ProtocolViolationReason =
	| "nonzero_exit_after_done"
	| "multiple_done"
	| "message_after_done";

/** Computes `ProtocolViolationReason` from one subprocess run's observed
 *  exit — see that type's doc comment for the rationale. Split out of
 *  `runRecordSubprocess`'s `close` handler purely to stay under this
 *  package's cognitive-complexity lint ceiling. */
function computeProtocolViolation(args: {
	code: number | null;
	doneCount: number;
	messageAfterDone: boolean;
	messages: readonly ProtocolMessage[];
	signal: NodeJS.Signals | null;
}): ProtocolViolationReason | undefined {
	const succeededDone = args.messages.find(
		(m) => m.type === "DONE" && m.status === "succeeded",
	);
	// A FAILED DONE legitimately exits non-zero — see the matching comment in
	// bin/connector-dev.ts. Only a claimed SUCCESS that the exit/signal then
	// contradicts is dishonest.
	const nonzeroExitAfterSucceededDone =
		Boolean(succeededDone) && (args.code !== 0 || Boolean(args.signal));
	let violation: ProtocolViolationReason | undefined;
	if (args.doneCount > 1) {
		violation = "multiple_done";
	} else if (args.messageAfterDone) {
		violation = "message_after_done";
	} else if (nonzeroExitAfterSucceededDone) {
		violation = "nonzero_exit_after_done";
	}
	return violation;
}

interface RecordRunResult {
	code: number | null;
	/** Every real Date.now()/new Date() value the connector process saw
	 *  during this run, in call order — see `createClockObserver`'s doc
	 *  comment (subprocess-fetch-preloads.ts). Stamped onto `run.clock.trace`
	 *  (format.ts) by this run's caller. */
	clockTrace: number[];
	interactions: ScenarioInteraction[];
	messages: ProtocolMessage[];
	normalizerNames: string[];
	/** FIX E: set to the offending raw line when the subprocess wrote a
	 *  nonempty stdout line that failed to parse as JSON, OR (repair wave 6,
	 *  P1-2 duty 1) parsed as JSON but carried a `type` that is not one of
	 *  `wire-registry.ts`'s `KNOWN_MESSAGE_TYPES` — either way, a
	 *  protocol-corrupt capture. `cause` distinguishes the two for an honest
	 *  report message (see `handleParsedLine`'s catch site) — a well-formed
	 *  JSON object with an unrecognized `type` is not "non-JSON" and must not
	 *  be reported as if it were. Populated at most once (the FIRST such
	 *  line): later lines don't overwrite it, so the reported line is always
	 *  the first violation observed. */
	protocolCorruptLine?: { cause: "non_json" | "unknown_type"; line: string };
	/** Set when this run's DONE-finality was violated — see
	 *  `ProtocolViolationReason`. Populated even when the subprocess's own
	 *  DONE said `status: "succeeded"`. */
	protocolViolation?: ProtocolViolationReason;
	signal: NodeJS.Signals | null;
	stderr: string;
	storageFailed: boolean;
	/** Any unanswered-prompt failures hit during this run (non-TTY, no
	 *  matching --answer) — surfaced so `recordOneRun` can report them the
	 *  same way a subprocess spawn/storage failure is reported. */
	unansweredInteractions: Array<{
		kind: string;
		message: string;
		requestId: string;
	}>;
	/** Private equality key for the selections this run answered — see
	 *  `selectionContextKey`. Never printed or persisted. */
	selectionContext: string | undefined;
	userInteractions: ScenarioUserInteraction[];
}

/** Raw shape of a Collection Profile INTERACTION message as parsed off the
 *  subprocess's stdout JSONL — richer than `ProtocolMessage` (which doesn't
 *  model `kind`/`request_id`/`schema`/`timeout_seconds`/`message`), so this
 *  is read directly off the parsed JSON rather than through that type. */
interface RawInteractionLine {
	kind: string;
	message: string;
	request_id: string;
	schema?: Record<string, unknown>;
	timeout_seconds?: number;
	type: "INTERACTION";
}

function isRawInteractionLine(value: unknown): value is RawInteractionLine {
	return (
		typeof value === "object" &&
		value !== null &&
		(value as { type?: unknown }).type === "INTERACTION" &&
		typeof (value as { request_id?: unknown }).request_id === "string" &&
		typeof (value as { kind?: unknown }).kind === "string" &&
		typeof (value as { message?: unknown }).message === "string"
	);
}

/** Builds the INTERACTION_RESPONSE for a pre-supplied `--answer`/`--answers`
 *  value — mirrors `bin/connector-dev.ts`'s `buildPreAnsweredResponse`. */
function buildPreAnsweredResponse(
	requestId: string,
	value: string,
): InteractionResponse {
	return {
		type: "INTERACTION_RESPONSE",
		request_id: requestId,
		status: "success",
		value,
		data: { code: value },
	};
}

/** Mirrors `bin/connector-dev.ts`'s `buildUnansweredResponse`. */
function buildUnansweredResponse(
	requestId: string,
	message: string,
): InteractionResponse {
	return {
		type: "INTERACTION_RESPONSE",
		request_id: requestId,
		status: "cancelled",
		error: {
			message: `no --answer supplied and stdin is not a TTY: ${message}`,
		},
	};
}

/**
 * `handleInteraction` (src/interaction-handler.ts) returns its own narrower
 * `InteractionResponse` type (`status: "success"|"cancelled"|"timeout"`,
 * `error.message` optional) — a pre-existing, deliberately separate type from
 * connector-runtime-protocol.ts's wire `InteractionResponse` (`status:
 * "success"|"cancelled"|"error"`, `error.message` required). The runtime's
 * own `sendInteraction` (connector-runtime.ts) only checks `type`/`request_id`
 * off stdin — it never validates `status`/`error` shape strictly — so this is
 * a safe, honest normalization at the boundary rather than a behavior change:
 * `"timeout"` maps to `"cancelled"` (the same terminal-failure family from
 * the connector's point of view), and a missing `error.message` gets a
 * fallback string so the required field is always populated.
 */
function toWireInteractionResponse(handled: {
	data?: Record<string, string>;
	error?: { code?: string; message?: string };
	request_id: string;
	status: "success" | "cancelled" | "timeout";
	type: "INTERACTION_RESPONSE";
}): InteractionResponse {
	return {
		type: "INTERACTION_RESPONSE",
		request_id: handled.request_id,
		status: handled.status === "timeout" ? "cancelled" : handled.status,
		...(handled.data === undefined ? {} : { data: handled.data }),
		...(handled.error === undefined
			? {}
			: { error: { message: handled.error.message ?? "interaction failed" } }),
	};
}

/**
 * FIX C: `kind: "credentials"` prompts must never persist a real
 * value/data — see format.ts's `ScenarioUserInteraction` doc comment. This
 * strips `value`/`data` and sets `redacted: true` regardless of what the
 * connector-runtime actually sent back, and is NOT affected by
 * `--persist-otp` (that flag only ever opts an OTP-kind prompt INTO verbatim
 * persistence — it has no effect on credentials, which stay redacted
 * unconditionally).
 */
const CREDENTIALS_INTERACTION_KIND = "credentials";

function isCredentialsPrompt(prompt: RawInteractionLine): boolean {
	return prompt.kind === CREDENTIALS_INTERACTION_KIND;
}

/**
 * P2-1 (repair wave 3A, third independent review): `kind: "otp"` prompts are
 * now redacted BY DEFAULT, exactly like credentials — see format.ts's
 * `ScenarioUserInteraction` doc comment for the corrected rationale. Verbatim
 * OTP persistence (the harness's PREVIOUS unconditional default) is now
 * opt-in via `--persist-otp`, which the caller must supply deliberately,
 * asserting the single-use/expired-by-replay-time semantics that make
 * verbatim retention safe for that specific provider — the recorder cannot
 * verify that assertion itself, so it never assumes it.
 */
const OTP_INTERACTION_KIND = "otp";

function isOtpPrompt(prompt: RawInteractionLine): boolean {
	return prompt.kind === OTP_INTERACTION_KIND;
}

/** Strips volatile fields (`request_id`/`type`) into the additive
 *  `ScenarioUserInteraction` shape (src/scenario/format.ts). Redacts the
 *  response entirely for a `credentials`-kind prompt (always — see
 *  `isCredentialsPrompt`'s doc comment) or an `otp`-kind prompt UNLESS
 *  `persistOtp` is true (P2-1 — see `isOtpPrompt`'s doc comment). */
function toScenarioUserInteraction(
	seq: number,
	prompt: RawInteractionLine,
	response: InteractionResponse,
	persistOtp: boolean,
): ScenarioUserInteraction {
	const mustRedact =
		isCredentialsPrompt(prompt) || (isOtpPrompt(prompt) && !persistOtp);
	if (mustRedact) {
		return {
			seq,
			prompt: {
				kind: prompt.kind,
				message: prompt.message,
				...(prompt.schema ? { schema: prompt.schema } : {}),
				...(prompt.timeout_seconds === undefined
					? {}
					: { timeout_seconds: prompt.timeout_seconds }),
			},
			response: {
				status: response.status,
				redacted: true,
			},
		};
	}
	return {
		seq,
		prompt: {
			kind: prompt.kind,
			message: prompt.message,
			...(prompt.schema ? { schema: prompt.schema } : {}),
			...(prompt.timeout_seconds === undefined
				? {}
				: { timeout_seconds: prompt.timeout_seconds }),
		},
		response: {
			status: response.status,
			...(response.value === undefined ? {} : { value: response.value }),
			...(response.data === undefined ? {} : { data: response.data }),
			...(response.error === undefined ? {} : { error: response.error }),
		},
	};
}

/** Marks a run whose selection context cannot be established. */
const UNKNOWN_SELECTION_CONTEXT = Symbol("unknown-selection-context");

/** Canonicalization bounds for a prompt schema. They keep a hostile or
 *  malformed schema from making the advisory walk an unbounded or cyclic
 *  value. A schema past them makes the run's selection context unknown. */
const MAX_SELECTION_SCHEMA_DEPTH = 64;
const MAX_SELECTION_SCHEMA_NODES = 4096;

/**
 * Canonical, selection-relevant projection of a prompt schema. Object key
 * order is not selection-relevant (the same schema is often serialized in a
 * different order), but array order and JSON types are. The projection is
 * private: it only feeds `selectionContextKey`, which is compared in memory
 * and never printed or persisted.
 *
 * Returns `undefined` when the value cannot be represented safely inside the
 * bounds (cycles, non-JSON values, or a hostile depth/node fan-out). A schema
 * that exists but cannot be compared makes the whole run's selection context
 * unknown rather than guessed.
 */
function canonicalSelectionSchema(value: unknown): unknown | undefined {
	let nodes = 0;
	const active = new Set<object>();
	const encode = (item: unknown, depth: number): unknown | undefined => {
		if (depth > MAX_SELECTION_SCHEMA_DEPTH) {
			return undefined;
		}
		nodes += 1;
		if (nodes > MAX_SELECTION_SCHEMA_NODES) {
			return undefined;
		}
		if (item === null) {
			return null;
		}
		if (typeof item !== "object") {
			if (typeof item === "string" || typeof item === "boolean") {
				return item;
			}
			return typeof item === "number" && Number.isFinite(item)
				? item
				: undefined;
		}
		if (active.has(item)) {
			return undefined;
		}
		active.add(item);
		try {
			if (Array.isArray(item)) {
				const encoded: unknown[] = [];
				for (const entry of item) {
					const next = encode(entry, depth + 1);
					if (next === undefined) {
						return undefined;
					}
					encoded.push(next);
				}
				return encoded;
			}
			// A null prototype keeps an own `__proto__` key (from JSON.parse) as
			// data. A plain object would treat the assignment as a prototype change.
			const encoded: Record<string, unknown> = Object.create(null);
			for (const key of Object.keys(item).sort()) {
				const next = encode((item as Record<string, unknown>)[key], depth + 1);
				if (next === undefined) {
					return undefined;
				}
				encoded[key] = next;
			}
			return encoded;
		} finally {
			active.delete(item);
		}
	};
	return encode(value, 0);
}

/**
 * Private, in-memory equality input for "did these runs answer the same
 * selections?". The persisted `user_interactions` redact credentials and OTP
 * values, so they cannot say whether two runs picked the same account or
 * resource; the advisory needs the raw answers, and must never print or
 * persist them (or a hash of them). The prompt schema is part of the
 * selection: the same answer index means a different account when the
 * schema's options differ between runs. It is canonicalized (sorted object
 * keys, arrays and types preserved) and counted in the same serialized
 * budget as the answers. An OTP exchange makes the whole run's context
 * unknown: nothing in the wire protocol binds a successful OTP to the same
 * account across runs, so the advisory does not infer it.
 */
function selectionContextEntry(
	prompt: RawInteractionLine,
	response: InteractionResponse,
): unknown {
	if (isOtpPrompt(prompt)) {
		return UNKNOWN_SELECTION_CONTEXT;
	}
	const entry: Record<string, unknown> = {
		kind: prompt.kind,
		message: prompt.message,
		response: {
			status: response.status,
			value: response.value,
			data: response.data,
			error: response.error,
		},
	};
	// A legacy prompt with no schema keeps the previous entry shape exactly.
	if (prompt.schema !== undefined) {
		const schema = canonicalSelectionSchema(prompt.schema);
		if (schema === undefined) {
			return UNKNOWN_SELECTION_CONTEXT;
		}
		entry.schema = schema;
	}
	return entry;
}

/** Largest serialized context (JavaScript string length, measured after
 *  `JSON.stringify`) kept for comparison; the answers are fully materialized
 *  before this check, so it limits what is retained, not memory or CPU. */
export const MAX_SELECTION_CONTEXT_LENGTH = 65_536;

/** `undefined` (unknown context; never equal to anything) when any entry is
 *  unknown, or the answers cannot be serialized or serialize past
 *  `MAX_SELECTION_CONTEXT_LENGTH`. */
export function selectionContextKey(
	entries: readonly unknown[],
): string | undefined {
	if (entries.includes(UNKNOWN_SELECTION_CONTEXT)) {
		return undefined;
	}
	try {
		const key = JSON.stringify(entries);
		return key.length <= MAX_SELECTION_CONTEXT_LENGTH ? key : undefined;
	} catch {
		return undefined;
	}
}

let transcriptRunNumber = 0;

/**
 * Prepares run N's raw protocol transcript and returns its path, or undefined
 * when `PDPP_SCENARIO_TRANSCRIPT_DIR` is unset or blank (see the file header).
 * Runs BEFORE the connector is spawned. The directory is created, or an
 * existing one tightened, to 0700; the run file is created empty or
 * TRUNCATED (a rerun into the same directory never appends to an old run)
 * and set to 0600.
 */
export function prepareScenarioTranscript(
	env: NodeJS.ProcessEnv,
	runNumber: number,
): string | undefined {
	const dir = env.PDPP_SCENARIO_TRANSCRIPT_DIR?.trim();
	if (!dir) {
		return undefined;
	}
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	const path = join(dir, `run${String(runNumber)}.jsonl`);
	writeFileSync(path, "", { mode: 0o600 });
	chmodSync(path, 0o600);
	return path;
}

/** Appends one protocol message to a prepared transcript file. */
export function appendScenarioTranscript(
	path: string,
	message: unknown,
	at: number,
): void {
	appendFileSync(path, `${JSON.stringify({ at, message })}\n`);
}

/**
 * Spawns the connector entrypoint with the RECORD preload installed via
 * NODE_OPTIONS, drives START over stdio, and reads back the preload's
 * captured interactions once the subprocess exits (the preload writes them
 * to `capturePath` on `process.on("exit")`, since a subprocess can't return
 * data to its parent any other way).
 *
 * FIX B: `capturePath` and the generated preload module both live inside
 * `args.workspace` (a 0700 mkdtemp directory — see
 * subprocess-fetch-preloads.ts's "Secure evidence workspace" section) rather
 * than loose in the shared OS tmpdir root. The caller (`recordOneRun` via
 * `captureRuns`/`main`) owns the workspace's lifecycle and cleans it up on
 * every terminal path.
 *
 * Also answers any Collection Profile INTERACTION the connector emits
 * mid-run (same `--answer`/`--answers`/TTY-prompt/fail-loud surface as
 * `bin/connector-dev.ts`) and captures each prompt/response pair into
 * `userInteractions` for this run's `ScenarioRun.user_interactions`.
 */
function runRecordSubprocess(args: {
	answers: Record<string, string>;
	connectorPath: string;
	/** When set, requests browser-driven HAR + storageState capture for THIS
	 *  run — see this file's "Browser-driven HAR capture" section. Threaded
	 *  into the subprocess's env as `HAR_RECORD_PATH_ENV`/
	 *  `STORAGE_STATE_RECORD_PATH_ENV` (browser-launch.ts), which
	 *  `acquireBrowserForConnector` reads for any connector that acquires a
	 *  browser context during this run. A fetch-only (non-browser) connector
	 *  simply never reads these vars, so setting them is harmless no-op
	 *  plumbing for that case — no HAR is produced because no browser
	 *  context is ever launched to produce one from. */
	harRecordPaths?: { harPath: string; storageStatePath: string };
	isTty: boolean;
	/** P2-1: when true, an `otp`-kind prompt's response is persisted
	 *  verbatim (the pre-repair default); when false (the new default),
	 *  it is redacted exactly like a `credentials` prompt. */
	persistOtp: boolean;
	startState: Record<string, unknown> | null;
	streams: readonly ManifestStream[];
	/** Inactivity watchdog window, in seconds — `--timeout` or
	 *  `DEFAULT_INACTIVITY_WINDOW_SECONDS`. See this file's "Inactivity
	 *  watchdog" section. */
	timeoutSeconds: number;
	workspace: ScenarioEvidenceWorkspace;
}): Promise<RecordRunResult> {
	return new Promise((resolvePromise, rejectPromise) => {
		const capturePath = join(
			args.workspace.dir,
			`capture-${String(process.pid)}-${String(Date.now())}.json`,
		);
		const preloadPath = writeRecordPreload(capturePath, args.workspace);
		transcriptRunNumber += 1;
		const transcriptPath = prepareScenarioTranscript(
			process.env,
			transcriptRunNumber,
		);

		const child = spawn(
			process.execPath,
			["--import", "tsx", args.connectorPath],
			{
				cwd: PACKAGE_ROOT,
				env: {
					...subprocessEnv(),
					NODE_OPTIONS: args.harRecordPaths
						? `--import ${preloadPath} --import ${POPUP_HAR_PRELOAD}`
						: `--import ${preloadPath}`,
					// See the identical setting (and its full rationale) in
					// bin/scenario-verify.ts's runReplaySubprocess: tsx's
					// persistent disk cache made its loader call Date.now()/
					// new Date() a different number of times transforming this
					// same connector module graph in record (this subprocess,
					// unisolated) vs. replay (sandboxed, cold cache) — disabling
					// it here makes both sides start from the same cold,
					// per-process cache shape every time.
					TSX_DISABLE_CACHE: "1",
					PATCHRIGHT_SKIP_BROWSER_DOWNLOAD:
						process.env.PATCHRIGHT_SKIP_BROWSER_DOWNLOAD ?? "",
					PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD:
						process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD ?? "",
					...(args.harRecordPaths
						? {
								[HAR_RECORD_PATH_ENV]: args.harRecordPaths.harPath,
								[STORAGE_STATE_RECORD_PATH_ENV]:
									args.harRecordPaths.storageStatePath,
							}
						: {}),
				},
				stdio: ["pipe", "pipe", "pipe"],
			},
		);

		const messages: ProtocolMessage[] = [];
		const userInteractions: ScenarioUserInteraction[] = [];
		const selectionEntries: unknown[] = [];
		const unansweredInteractions: RecordRunResult["unansweredInteractions"] =
			[];
		let stdoutBuffer = "";
		let stderr = "";
		let interactionArrivalIndex = 0;
		let userInteractionSeq = 0;
		let doneCount = 0;
		let messageAfterDone = false;
		// FIX E: the FIRST nonempty stdout line that fails JSON.parse, OR
		// (repair wave 6, P1-2 duty 1) parses fine but carries an unrecognized
		// `type` — marks this run's capture incomplete and, at the CLI level,
		// exits nonzero quoting the offending line. Unlike scenario-verify's
		// REPLAY-side strictness (which fails hard mid-run), recording tolerates
		// the subprocess continuing (matches this function's pre-existing
		// "ignore, keep going" tolerance for stray output) — but the capture as
		// a whole must never be reported as trustworthy once protocol-corrupt
		// output has been observed.
		let protocolCorruptLine:
			| { cause: "non_json" | "unknown_type"; line: string }
			| undefined;
		// FIX 2: the most recent message's type/label and when it arrived, kept
		// for the watchdog's partial-evidence report — "how long ago" is
		// computed against this at fire time, so the report names exactly what
		// was last observed rather than a vague "it hung".
		let lastMessageSeenAt:
			| { at: number; label: string; type: string }
			| undefined;
		const watchdog = createInactivityWatchdog(
			args.timeoutSeconds * 1000,
			() => {
				child.kill("SIGKILL");
				rejectPromise(
					new WatchdogTimeoutError(args.timeoutSeconds, {
						messages,
						...(lastMessageSeenAt === undefined ? {} : { lastMessageSeenAt }),
					}),
				);
			},
		);

		const answerInteraction = (raw: RawInteractionLine): void => {
			const arrivalIndex = interactionArrivalIndex;
			interactionArrivalIndex += 1;
			const preAnswered = resolvePreAnsweredValue(
				args.answers,
				raw.request_id,
				arrivalIndex,
			);
			const record = (response: InteractionResponse): void => {
				userInteractionSeq += 1;
				selectionEntries.push(selectionContextEntry(raw, response));
				userInteractions.push(
					toScenarioUserInteraction(
						userInteractionSeq,
						raw,
						response,
						args.persistOtp,
					),
				);
				child.stdin.write(`${JSON.stringify(response)}\n`);
				// CRITICAL: an operator answering an INTERACTION prompt is not a
				// hang — the watchdog was suspended the moment the INTERACTION line
				// was read (see `handleParsedLine` below); resume it now that the
				// response has actually been written back to the child's stdin.
				watchdog.resume();
			};
			if (preAnswered !== undefined) {
				record(buildPreAnsweredResponse(raw.request_id, preAnswered));
				return;
			}
			if (!args.isTty) {
				unansweredInteractions.push({
					requestId: raw.request_id,
					kind: raw.kind,
					message: raw.message,
				});
				record(buildUnansweredResponse(raw.request_id, raw.message));
				return;
			}
			const schema: InteractionMessage["schema"] = raw.schema as
				| InteractionMessage["schema"]
				| undefined;
			const interactionMessage: InteractionMessage = {
				kind: raw.kind,
				message: raw.message,
				request_id: raw.request_id,
				...(schema === undefined ? {} : { schema }),
				...(raw.timeout_seconds === undefined
					? {}
					: { timeout_seconds: raw.timeout_seconds }),
			};
			handleInteraction(interactionMessage, {
				connectorName: args.connectorPath,
			})
				.then((response) => {
					record(toWireInteractionResponse(response));
				})
				.catch(() => undefined);
		};

		const isDoneLine = (parsed: unknown): parsed is ProtocolMessage =>
			parsed !== null &&
			typeof parsed === "object" &&
			(parsed as { type?: unknown }).type === "DONE";

		// Handles one already-JSON-parsed stdout line. Split out of the
		// `stdout.on("data")` handler purely to stay under this package's
		// cognitive-complexity lint ceiling — behavior is unchanged from the
		// inline version.
		//
		// Repair wave 6 (P1-2 duty 1): `assertKnownMessageType` (wire-registry.ts)
		// rejects a well-formed JSON object whose `type` is not one of
		// `EmittedMessage`'s declared kinds — thrown here, it is caught by this
		// function's caller (the `try`/`catch` around `handleParsedLine` in the
		// `stdout.on("data")` handler below), which folds it into the SAME
		// `protocolCorruptLine`/"protocol-corrupt stdout" rejection path a
		// non-JSON line already takes — an unrecognized-type message and a
		// non-JSON line are both "this line is not a valid Collection Profile
		// protocol message", so recording fails the same honest way for either.
		const handleParsedLine = (parsed: unknown): void => {
			assertKnownMessageType(parsed);
			// Every known message goes to the transcript, INTERACTION prompts
			// included (they return early below).
			if (transcriptPath) {
				appendScenarioTranscript(transcriptPath, parsed, Date.now());
			}
			lastMessageSeenAt = {
				at: Date.now(),
				type: (parsed as { type: string }).type,
				label: labelForMessage(parsed as ProtocolMessage),
			};
			if (doneCount > 0) {
				// A message after DONE (including a second DONE) violates DONE
				// finality — see `ProtocolViolationReason`. Still recorded (for
				// diagnostics) but must not re-trigger the stdin-close side effect.
				messageAfterDone = true;
			}
			if (isRawInteractionLine(parsed)) {
				// CRITICAL: an operator thinking at a TTY prompt is not a hang.
				// Suspend BEFORE `answerInteraction` does anything else — the TTY
				// branch inside it can wait arbitrarily long on a human via
				// `handleInteraction`, and that wait must never count against the
				// inactivity window. Resumed by `record()`'s `watchdog.resume()`
				// call above, once the response is actually written back to stdin
				// (covers every answering path: pre-answered, non-TTY-unanswered,
				// and the real TTY prompt).
				watchdog.suspend();
				answerInteraction(parsed);
				return;
			}
			if (isDetailGapsPageRequestLine(parsed)) {
				// This host keeps no detail-gap ledger, so every page is empty. Left
				// unanswered, a connector that pages pending gaps waits on stdin
				// until the inactivity watchdog kills it, with no DONE.
				child.stdin.write(
					`${JSON.stringify(emptyDetailGapsPage(parsed.request_id))}\n`,
				);
			}
			if (isDoneLine(parsed)) {
				doneCount += 1;
				// See bin/connector-dev.ts's matching comment: stdin is left open
				// (not `.end()`-ed) so INTERACTION_RESPONSE writes can reach the
				// child later, so this CLI (the "runtime" from the child's point of
				// view) must end stdin once DONE is observed or connector-exit.ts's
				// flushAndExitAfterRuntimeAck hangs waiting for an EOF nobody sends.
				child.stdin.end();
			}
			messages.push(parsed as ProtocolMessage);
		};

		// Repair wave 6 (P1-2 duty 1): parses and type-checks one nonempty
		// stdout line as two separate steps so the FIRST protocol-corrupt line's
		// `cause` is reported honestly — "non_json" only when `JSON.parse`
		// itself threw, "unknown_type" when the line parsed fine but
		// `handleParsedLine`'s `assertKnownMessageType` rejected its `type`.
		// Matches connector-dev's tolerance for stray output: still drains
		// stdout and keeps the subprocess running rather than tearing it down
		// mid-run. Split out of the `stdout.on("data")` handler purely to stay
		// under this package's cognitive-complexity lint ceiling — behavior is
		// unchanged from the inline version.
		const processStdoutLine = (line: string): void => {
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				if (protocolCorruptLine === undefined) {
					protocolCorruptLine = { line, cause: "non_json" };
				}
				return;
			}
			try {
				handleParsedLine(parsed);
			} catch {
				if (protocolCorruptLine === undefined) {
					protocolCorruptLine = { line, cause: "unknown_type" };
				}
			}
		};

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			// Activity — resets the inactivity window (a no-op while suspended
			// for a pending INTERACTION; see `answerInteraction`/`handleParsedLine`
			// above).
			watchdog.touch();
			stdoutBuffer += chunk;
			let newlineIndex = stdoutBuffer.indexOf("\n");
			while (newlineIndex !== -1) {
				const line = stdoutBuffer.slice(0, newlineIndex);
				stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
				if (line.trim()) {
					processStdoutLine(line);
				}
				newlineIndex = stdoutBuffer.indexOf("\n");
			}
		});
		child.stderr.setEncoding("utf8");
		const forwardDiagnostics = createDiagnosticForwarder((line) =>
			process.stderr.write(`${line}\n`),
		);
		child.stderr.on("data", (chunk: string) => {
			watchdog.touch();
			stderr += chunk;
			forwardDiagnostics(chunk);
		});
		child.on("error", (err) => {
			watchdog.dispose();
			rejectPromise(err);
		});
		child.on("close", (code, signal) => {
			watchdog.dispose();
			let capture: {
				clockTrace?: number[];
				incomplete?: boolean;
				interactions: ScenarioInteraction[];
				normalizerNames: string[];
				pendingAtExit?: number;
				storageFailed: boolean;
				truncatedCount?: number;
			};
			try {
				capture = JSON.parse(
					readFileSync(capturePath, "utf8"),
				) as typeof capture;
			} catch (err) {
				rejectPromise(
					new Error(
						`scenario-record: failed to read capture file ${capturePath}: ${err instanceof Error ? err.message : String(err)}`,
					),
				);
				return;
			}
			const protocolViolation = computeProtocolViolation({
				messages,
				doneCount,
				messageAfterDone,
				code,
				signal,
			});
			resolvePromise({
				code,
				signal,
				messages,
				stderr,
				interactions: capture.interactions,
				normalizerNames: capture.normalizerNames,
				clockTrace: capture.clockTrace ?? [],
				// Any incompleteness signal from the preload (recorder storage error,
				// truncated body, or a request still in flight at exit) makes the
				// capture untrustworthy - fold them all into storageFailed so every
				// downstream complete:false path fires.
				storageFailed:
					capture.storageFailed ||
					capture.incomplete === true ||
					(capture.truncatedCount ?? 0) > 0 ||
					(capture.pendingAtExit ?? 0) > 0,
				selectionContext: selectionContextKey(selectionEntries),
				userInteractions,
				unansweredInteractions,
				...(protocolViolation ? { protocolViolation } : {}),
				...(protocolCorruptLine === undefined ? {} : { protocolCorruptLine }),
			});
		});

		const startMessage = {
			type: "START",
			scope: { streams: args.streams.map((s) => ({ name: s.name })) },
			...(args.startState === null ? {} : { state: args.startState }),
		};
		// NOT `.end()`: see the matching comment in bin/connector-dev.ts's
		// `runAndStream` — an INTERACTION mid-run needs this same stdin to carry
		// an INTERACTION_RESPONSE back later.
		child.stdin.write(`${JSON.stringify(startMessage)}\n`);
	});
}

/**
 * P1-1 (seventh review): captures `ops` alongside `ids`/`record_sha256s`,
 * index-aligned — each entry is the RECORD's normalized op
 * (`messagesToRecordsAndState`'s `op: "upsert" | "delete"` projection,
 * subprocess-fetch-preloads.ts). Always populated: `ops` is MANDATORY on
 * `ScenarioStreamExpectation` (format.ts, eighth review) — validateScenario
 * rejects any scenario missing it, so there is no legacy tier and no path
 * where this recorder could omit it.
 */
function expectedForRecords(
	records: Array<{
		data: unknown;
		id: string;
		op: "upsert" | "delete";
		stream: string;
	}>,
	/** Declared per-stream comparison exclusions — see
	 *  `src/scenario/record-comparison-fields.ts`. Hashing the PROJECTED record
	 *  here (and identically in `verify.ts`) is what lets a connector whose
	 *  records carry a collection-time value replay at all. */
	excludedFields: ExcludedFieldsByStream,
): ScenarioRun["expected"]["records"] {
	const byStream = new Map<
		string,
		Array<{ data: unknown; id: string; op: "upsert" | "delete" }>
	>();
	for (const r of records) {
		const bucket = byStream.get(r.stream);
		if (bucket) {
			bucket.push(r);
		} else {
			byStream.set(r.stream, [r]);
		}
	}
	const out: ScenarioRun["expected"]["records"] = {};
	for (const [stream, recs] of byStream) {
		out[stream] = {
			count: recs.length,
			ids: recs.map((r) => r.id),
			ops: recs.map((r) => r.op),
			record_sha256s: recs.map((r) =>
				hashCanonicalJson(
					projectRecordForComparison(r.data, excludedFields.get(stream) ?? []),
				),
			),
		};
	}
	return out;
}

/** Bundles the recording-run options that stay constant across run 1 and
 *  (when captured) run 2 of a single `scenario-record` invocation. Despite
 *  the name (pre-existing), also carries `timeoutSeconds` — the inactivity
 *  watchdog window is likewise a per-invocation constant threaded through
 *  every run the same way. */
interface InteractionOptions {
	answers: Record<string, string>;
	isTty: boolean;
	/** P2-1: `--persist-otp` — see `runRecordSubprocess`'s matching field doc
	 *  comment. */
	persistOtp: boolean;
	/** `--timeout <seconds>` — see `runRecordSubprocess`'s matching field doc
	 *  comment. */
	timeoutSeconds: number;
}

async function recordOneRun(
	connectorPath: string,
	streams: readonly ManifestStream[],
	startState: Record<string, unknown> | null,
	interactionOptions: InteractionOptions,
	workspace: ScenarioEvidenceWorkspace,
	harRecordPaths?: { harPath: string; storageStatePath: string },
): Promise<{
	clockTrace: number[];
	finalState: Record<string, unknown>;
	interactions: ScenarioInteraction[];
	normalizerNames: string[];
	ok: boolean;
	protocolTrace: NormalizedTraceEntry[];
	records: Array<{
		data: unknown;
		id: string;
		op: "upsert" | "delete";
		stream: string;
		wireKey: string | string[];
	}>;
	reason?: string;
	selectionContext: string | undefined;
	userInteractions: ScenarioUserInteraction[];
}> {
	const result = await runRecordSubprocess({
		connectorPath,
		streams,
		startState,
		answers: interactionOptions.answers,
		isTty: interactionOptions.isTty,
		persistOtp: interactionOptions.persistOtp,
		timeoutSeconds: interactionOptions.timeoutSeconds,
		workspace,
		...(harRecordPaths ? { harRecordPaths } : {}),
	});
	const done = result.messages.find((m) => m.type === "DONE");
	// `msg.data` is the parsed, validated wire RECORD payload. Retain this
	// reference for the advisory before `expectedForRecords` applies the
	// replay-comparison exclusions; no post-normalizer data is called raw.
	const { records, stateMessages } = messagesToRecordsAndState(result.messages);
	const finalState: Record<string, unknown> = { ...startState };
	for (const s of stateMessages) {
		finalState[s.stream] = s.cursor;
	}
	// FIX 1 — protocol-trace oracle: the same normalization
	// `src/scenario/verify.ts`'s `buildProtocolTrace` applies to the replaying
	// subprocess's messages, applied here to the RECORDING subprocess's
	// messages, so `expected.protocol_trace` and the actual replay trace are
	// built by the identical function. `result.messages` is every parsed
	// stdout line (JSON.parse output, cast to the narrower `ProtocolMessage`
	// type) — the runtime fields `buildProtocolTrace` reads (reason/message/
	// stream/status/error/...) are present on the underlying parsed JSON even
	// though `ProtocolMessage` doesn't model them, so this cast is safe: it is
	// the same data `messagesToRecordsAndState` above already reads off the
	// same array for RECORD/STATE.
	const protocolTrace = buildProtocolTrace(
		result.messages as unknown as RawTraceMessage[],
	);
	if (result.storageFailed) {
		return {
			ok: false,
			reason:
				"recorder preload reported a storage failure while capturing interactions",
			interactions: result.interactions,
			clockTrace: result.clockTrace,
			normalizerNames: result.normalizerNames,
			records,
			finalState,
			protocolTrace,
			selectionContext: result.selectionContext,
			userInteractions: result.userInteractions,
		};
	}
	// FIX E: a nonempty non-JSON stdout line means this capture is
	// protocol-corrupt — the subprocess wrote something that isn't a valid
	// Collection Profile message, so the recorded run cannot be trusted as a
	// faithful capture even if it otherwise reached a succeeded DONE. Repair
	// wave 6 (P1-2 duty 1): a well-formed JSON object whose `type` is not one
	// of `wire-registry.ts`'s `KNOWN_MESSAGE_TYPES` is reported the same way,
	// but with an honest "unrecognized type" message rather than "non-JSON
	// line" (`result.protocolCorruptLine.cause` distinguishes the two).
	if (result.protocolCorruptLine !== undefined) {
		const { cause, line } = result.protocolCorruptLine;
		const reasonDetail =
			cause === "non_json"
				? `subprocess wrote a non-JSON line: ${JSON.stringify(line)}`
				: `subprocess wrote a protocol message with an unrecognized type: ${JSON.stringify(line)}`;
		return {
			ok: false,
			reason: `protocol-corrupt stdout: ${reasonDetail}`,
			interactions: result.interactions,
			clockTrace: result.clockTrace,
			normalizerNames: result.normalizerNames,
			records,
			finalState,
			protocolTrace,
			selectionContext: result.selectionContext,
			userInteractions: result.userInteractions,
		};
	}
	if (result.unansweredInteractions.length > 0) {
		const names = result.unansweredInteractions.map(
			(u) => `${u.kind} (request_id=${u.requestId}): ${u.message}`,
		);
		return {
			ok: false,
			reason: `unanswered interaction prompt(s) — no --answer supplied and stdin is not a TTY: ${names.join("; ")}`,
			interactions: result.interactions,
			clockTrace: result.clockTrace,
			normalizerNames: result.normalizerNames,
			records,
			finalState,
			protocolTrace,
			selectionContext: result.selectionContext,
			userInteractions: result.userInteractions,
		};
	}
	// A succeeded DONE is not self-certifying — see `ProtocolViolationReason`.
	// This check takes priority over the plain DONE-status check below because
	// it can fire even when `done?.status === "succeeded"`.
	if (result.protocolViolation) {
		return {
			ok: false,
			reason: `protocol_violation: ${result.protocolViolation} (DONE status=${done?.status ?? "none"}, exit code=${String(result.code)}, signal=${String(result.signal)})`,
			interactions: result.interactions,
			clockTrace: result.clockTrace,
			normalizerNames: result.normalizerNames,
			records,
			finalState,
			protocolTrace,
			selectionContext: result.selectionContext,
			userInteractions: result.userInteractions,
		};
	}
	if (done?.status !== "succeeded") {
		return {
			ok: false,
			reason: `connector run did not reach a succeeded DONE: ${JSON.stringify(done)}; stderr=${result.stderr}`,
			interactions: result.interactions,
			clockTrace: result.clockTrace,
			normalizerNames: result.normalizerNames,
			records,
			finalState,
			protocolTrace,
			selectionContext: result.selectionContext,
			userInteractions: result.userInteractions,
		};
	}
	return {
		ok: true,
		interactions: result.interactions,
		clockTrace: result.clockTrace,
		normalizerNames: result.normalizerNames,
		records,
		finalState,
		protocolTrace,
		selectionContext: result.selectionContext,
		userInteractions: result.userInteractions,
	};
}

/** FIX 3: counts one stream's cursor as a rough "how much state" signal —
 *  the number of keys for a plain-object cursor (e.g. ynab's
 *  budget-id-keyed accounts/transactions cursors), the number of entries
 *  for an array cursor, or 1 for any other (scalar/null) cursor shape.
 *  Deliberately generic and honestly labeled "entries", not "accounts" or
 *  any connector-specific noun this function can't actually verify — cursor
 *  shape varies per connector (see this function's caller's doc comment). */
function countCursorEntries(cursor: unknown): number {
	if (Array.isArray(cursor)) {
		return cursor.length;
	}
	if (cursor !== null && typeof cursor === "object") {
		return Object.keys(cursor).length;
	}
	return 1;
}

/**
 * FIX 3: run 2's "RECORDING … state seeded from run 1" line used to
 * interpolate run 1's ENTIRE final state verbatim — observed live: a 3KB
 * JSON blob of per-account fingerprints dumped straight into a progress
 * line. Replaced with a one-line-per-invocation summary: each seeded
 * stream's name and a rough entry count (see `countCursorEntries`'s doc
 * comment for what "entries" means per cursor shape — it is NOT always
 * "accounts", just whatever the cursor's own top-level shape happens to be).
 * The full state is never lost — it still lands in the scenario file's
 * `run.start.state` where any developer who needs the real value can read
 * it, exactly as it always has.
 */
function summarizeSeededState(finalState: Record<string, unknown>): string {
	const streamNames = Object.keys(finalState).sort((a, b) =>
		a.localeCompare(b),
	);
	if (streamNames.length === 0) {
		return "state seeded from run 1 (no streams)";
	}
	const parts = streamNames.map(
		(name) =>
			`${name}: ${String(countCursorEntries(finalState[name]))} cursors`,
	);
	return `state seeded from run 1 (${parts.join(", ")})`;
}

interface CaptureRunsResult {
	/** Per-run browser-capture artifacts this invocation produced (only
	 *  populated entries; empty when `--record-har` was not passed). Index
	 *  aligned with `runs` — `browserCaptures[i]` is `runs[i]`'s capture, if
	 *  any. `main()` moves these workspace-scoped temp files to their final
	 *  scenario-relative location once `outPath` is known, then rewrites
	 *  each corresponding `runs[i].environment.network` to point at the
	 *  final relative path — see "Browser-driven HAR capture" in this file's
	 *  module docstring. */
	browserCaptures: Array<BrowserCaptureArtifact | undefined>;
	complete: boolean;
	normalizerNames: Set<string>;
	rawObservationSummary: RawObservationSummary;
	runs: ScenarioRun[];
}

/** One run's HAR + storageState capture, still at its WORKSPACE-scoped temp
 *  path (not yet moved next to the scenario file — see `finalizeBrowserCapture`).
 *  `harEntryCount === 0` or `harFlushed === false` means recording was
 *  requested but produced nothing usable (crash before context.close(), a
 *  fetch-only connector that never launched a browser, etc.) — that run's
 *  `environment.network` stays `recorded-http`, never a false
 *  `recorded-browser` claim. See `resolveRunEnvironment`. */
interface BrowserCaptureArtifact {
	harEntryCount: number;
	harFlushed: boolean;
	harPath: string;
	storageStateFlushed: boolean;
	storageStatePath: string;
}

/**
 * Counts HAR entries the same way `browser-har-replay.ts`'s
 * `countHarEntries` does (duplicated per-file, matching this package's
 * existing record/verify/replay split-file convention — see e.g.
 * `computeProtocolViolation`'s sibling in bin/connector-dev.ts). Returns 0
 * for a missing/unparseable HAR or one with no `log.entries` array, rather
 * than throwing — this is a best-effort count for the scenario's own
 * `har_entry_count` field, not a validity gate (browser-har-replay.ts's
 * `resolveBrowserEvidence` is the actual pre-flight gate on the replay
 * side).
 */
function countHarEntriesForRecord(harPath: string): number {
	let parsed: { log?: { entries?: unknown[] } };
	try {
		parsed = JSON.parse(readFileSync(harPath, "utf8")) as {
			log?: { entries?: unknown[] };
		};
	} catch {
		return 0;
	}
	const entries = parsed.log?.entries;
	return Array.isArray(entries) ? entries.length : 0;
}

/**
 * Distinct request origins (`scheme://host[:port]`, matching
 * `ScenarioProviderContact.authorities`' own shape) observed across a HAR
 * file's entries — the recorded-browser counterpart to
 * `computeProviderContact`'s recorded-http `authorities` set, which only
 * ever sees `ScenarioInteraction[]` (empty for a browser-driven run; browser
 * traffic is captured as a HAR, never as `interactions`). Without this, a
 * complete recorded-browser capture with real traffic printed
 * `evidence_class: synthetic-spike — zero requests were observed` and
 * `provider_contact: authorities=[] completed_requests=0 observed=false` —
 * both literally false for a run that made real non-loopback requests, just
 * not through the recorded-http path this label used to check exclusively.
 *
 * Best-effort, matching `countHarEntriesForRecord`'s posture: a missing/
 * unparseable HAR, a missing `log.entries` array, or an entry with a
 * missing/malformed `request.url` contributes nothing rather than throwing
 * — this grounds a disclosure label, not a correctness gate.
 */
function extractHarAuthorities(harPath: string): string[] {
	let parsed: { log?: { entries?: Array<{ request?: { url?: unknown } }> } };
	try {
		parsed = JSON.parse(readFileSync(harPath, "utf8")) as {
			log?: { entries?: Array<{ request?: { url?: unknown } }> };
		};
	} catch {
		return [];
	}
	const entries = parsed.log?.entries;
	if (!Array.isArray(entries)) {
		return [];
	}
	const authorities = new Set<string>();
	for (const entry of entries) {
		const url = entry.request?.url;
		if (typeof url !== "string") {
			continue;
		}
		try {
			authorities.add(new URL(url).origin);
		} catch {
			// A malformed URL in one HAR entry must not crash the whole label —
			// skip it and keep whatever other entries parsed cleanly.
		}
	}
	return [...authorities];
}

/**
 * Requests HAR + storageState recording for ONE run at workspace-scoped
 * temp paths, runs it, then checks (via `fileFlushOutcome` — the same
 * nonempty-file honesty check `browser-launch.ts`'s
 * `HarRecordingOutcome`/`StorageStateRecordingOutcome` use) whether either
 * artifact actually landed. Called only when `--record-har` was passed;
 * `undefined` `harRecordPaths` (the normal case) skips all of this and
 * `recordOneRun` behaves exactly as it did before this feature existed.
 */
async function recordOneRunWithOptionalHar(
	connectorPath: string,
	streams: readonly ManifestStream[],
	startState: Record<string, unknown> | null,
	interactionOptions: InteractionOptions,
	workspace: ScenarioEvidenceWorkspace,
	recordHar: boolean,
	runIndex: number,
): Promise<{
	browserCapture: BrowserCaptureArtifact | undefined;
	result: Awaited<ReturnType<typeof recordOneRun>>;
}> {
	if (!recordHar) {
		const result = await recordOneRun(
			connectorPath,
			streams,
			startState,
			interactionOptions,
			workspace,
		);
		return { result, browserCapture: undefined };
	}
	const harPath = join(workspace.dir, `run${String(runIndex)}.har`);
	const storageStatePath = join(
		workspace.dir,
		`run${String(runIndex)}.storage-state.json`,
	);
	const result = await recordOneRun(
		connectorPath,
		streams,
		startState,
		interactionOptions,
		workspace,
		{
			harPath,
			storageStatePath,
		},
	);
	const [harOutcome, storageStateOutcome] = await Promise.all([
		fileFlushOutcome(harPath),
		fileFlushOutcome(storageStatePath),
	]);
	const harEntryCount = harOutcome.flushed
		? countHarEntriesForRecord(harPath)
		: 0;
	return {
		result,
		browserCapture: {
			harPath,
			storageStatePath,
			harFlushed: harOutcome.flushed,
			storageStateFlushed: storageStateOutcome.flushed,
			harEntryCount,
		},
	};
}

/**
 * Resolves ONE run's `environment.network` honestly from what was actually
 * observed — never a hardcoded `recorded-browser` just because
 * `--record-har` was passed (mirrors this file's existing
 * `computeEvidenceClass`'s "mechanical, never a constant" posture). A HAR
 * that never flushed, or flushed with zero entries (fetch-only connector
 * that never launched a browser; a crash before `context.close()`), keeps
 * this run's TRUE driver, `recorded-http` — claiming `recorded-browser`
 * with no usable HAR would just hand `browser-har-replay.ts`'s
 * `resolveBrowserEvidence` a guaranteed pre-flight failure instead of an
 * honest "this run didn't use the browser driver" fact. `harPath`/
 * `storageStatePath` here are the FINAL scenario-relative filenames (see
 * `finalizeBrowserCapture`), not the workspace temp paths.
 */
function resolveRunEnvironment(
	capture: BrowserCaptureArtifact | undefined,
	finalHarPath: string,
	finalStorageStatePath: string,
): NonNullable<ScenarioRun["environment"]> {
	if (
		capture?.harFlushed &&
		capture.harEntryCount > 0 &&
		capture.storageStateFlushed
	) {
		return {
			network: {
				driver: "recorded-browser",
				har_path: finalHarPath,
				storage_state_path: finalStorageStatePath,
				har_entry_count: capture.harEntryCount,
			},
		};
	}
	return { network: { driver: "recorded-http" } };
}

/** Drives run 1 (always) and, when requested and run 1 succeeded, run 2
 *  (seeded from run 1's actual committed state). Split out of `main` purely
 *  to stay under this package's cognitive-complexity lint ceiling — behavior
 *  is unchanged from the inline version. */
async function captureRuns(
	args: CliArgs,
	connectorPath: string,
	streams: readonly ManifestStream[],
	interactionOptions: InteractionOptions,
	workspace: ScenarioEvidenceWorkspace,
): Promise<CaptureRunsResult> {
	// Read once per capture: both runs must hash under the SAME projection, and
	// `scenario-verify` reads the same declaration when it recomputes.
	const excludedComparisonFields = readExcludedComparisonFields(args.connector);
	const streamNames = JSON.stringify(streams.map((stream) => stream.name));
	// Comparable only when the runs also answered the same selections. An
	// unknown selection context is unique per run, so it never compares equal.
	const observationScopeKey = (
		run: number,
		selectionContext: string | undefined,
	): string =>
		`${streamNames}|${selectionContext ?? `unknown-selection-run-${String(run)}`}`;
	process.stdout.write(
		`RECORDING ${args.connector} — run 1 (full refresh, state=null)\n`,
	);
	const run1StartedAt = new Date().toISOString();
	const { result: run1, browserCapture: run1Capture } =
		await recordOneRunWithOptionalHar(
			connectorPath,
			streams,
			null,
			interactionOptions,
			workspace,
			args.recordHar,
			1,
		);

	const runs: ScenarioRun[] = [];
	const browserCaptures: Array<BrowserCaptureArtifact | undefined> = [];
	const observationRuns: RawObservationRun[] = run1.ok
		? [
				{
					records: run1.records,
					run: 1,
					scopeKey: observationScopeKey(1, run1.selectionContext),
				},
			]
		: [];
	let complete = run1.ok;
	const normalizerNames = new Set(run1.normalizerNames);

	// FIX 5 — modality-neutral envelope, resolved honestly per run by
	// `resolveRunEnvironment` (below) rather than a hardcoded literal. The
	// FINAL scenario-relative filenames are placeholders here — `main()`
	// rewrites them once `outPath` (and therefore the scenario's own
	// directory) is known; see this file's "Browser-driven HAR capture"
	// module-docstring section.
	runs.push({
		// Stamp the run's actual start time so replay can pin Date.now() to it
		// (see PDPP_SCENARIO_CLOCK_FIXED_NOW_ENV) and wall-clock-dependent
		// request planning stays deterministic across record and replay.
		clock: { fixed_now: run1StartedAt, trace: run1.clockTrace },
		environment: resolveRunEnvironment(
			run1Capture,
			"run1.har",
			"run1.storage-state.json",
		),
		start: {
			scope: { streams: streams.map((s) => ({ name: s.name })) },
			state: null,
		},
		interactions: run1.interactions,
		expected: {
			records: expectedForRecords(run1.records, excludedComparisonFields),
			final_state: run1.finalState,
			protocol_trace: run1.protocolTrace,
		},
		...(run1.userInteractions.length > 0
			? { user_interactions: run1.userInteractions }
			: {}),
	});
	browserCaptures.push(run1Capture);

	if (!run1.ok) {
		process.stderr.write(`FAILED run 1: ${run1.reason ?? "unknown"}\n`);
	}

	if (complete && args.runs === 2) {
		process.stdout.write(
			`RECORDING ${args.connector} — run 2 (incremental, ${summarizeSeededState(run1.finalState)})\n`,
		);
		const run2StartedAt = new Date().toISOString();
		const { result: run2, browserCapture: run2Capture } =
			await recordOneRunWithOptionalHar(
				connectorPath,
				streams,
				run1.finalState,
				interactionOptions,
				workspace,
				args.recordHar,
				2,
			);
		if (run2.ok) {
			observationRuns.push({
				records: run2.records,
				run: 2,
				scopeKey: observationScopeKey(2, run2.selectionContext),
			});
		}
		for (const name of run2.normalizerNames) {
			normalizerNames.add(name);
		}
		runs.push({
			clock: { fixed_now: run2StartedAt, trace: run2.clockTrace },
			environment: resolveRunEnvironment(
				run2Capture,
				"run2.har",
				"run2.storage-state.json",
			),
			start: {
				scope: { streams: streams.map((s) => ({ name: s.name })) },
				state: run1.finalState,
				state_from_run: 0,
			},
			interactions: run2.interactions,
			expected: {
				records: expectedForRecords(run2.records, excludedComparisonFields),
				final_state: run2.finalState,
				protocol_trace: run2.protocolTrace,
			},
			...(run2.userInteractions.length > 0
				? { user_interactions: run2.userInteractions }
				: {}),
		});
		browserCaptures.push(run2Capture);
		if (!run2.ok) {
			complete = false;
			process.stderr.write(`FAILED run 2: ${run2.reason ?? "unknown"}\n`);
		}
	}

	let rawObservationSummary: RawObservationSummary;
	try {
		// Metadata collection runs inside the advisory boundary: a hostile or
		// malformed manifest schema must never abort an otherwise good capture.
		const observationMetadata = args.entrypoint
			? []
			: rawObservationMetadata(streams, excludedComparisonFields);
		rawObservationSummary = analyzeRawObservations(
			observationRuns,
			observationMetadata,
		);
	} catch {
		// Advisory analysis is deliberately outside capture success semantics.
		// Do not include an exception message, which could contain record data.
		rawObservationSummary = {
			identityLimit: 250,
			missingIdentityRecords: 0,
			oversizedIdentityRecords: 0,
			unknownStreamSampleLimit: 50,
			streams: [],
			truncated: false,
			limitations: [
				"Raw observation analysis failed; no stability verdict was produced.",
			],
		};
	}
	return {
		runs,
		complete,
		normalizerNames,
		browserCaptures,
		rawObservationSummary,
	};
}

/**
 * Moves `sourcePath` to `destPath`, tolerating a cross-filesystem move.
 * `renameSync` is the fast path (same-filesystem, atomic) but throws `EXDEV`
 * when the two paths are on different filesystems/mounts — a REAL
 * possibility here, not a theoretical one: `createScenarioEvidenceWorkspace`
 * (subprocess-fetch-preloads.ts) uses `os.tmpdir()`, which is commonly
 * tmpfs, while `outPath` (this run's scenario file, default
 * `runs/<connector>/...` under this package's OWN directory, or an
 * operator-supplied `--out`) is commonly on a regular disk-backed
 * filesystem — the exact tmpfs-vs-disk split this host itself exhibits.
 * Falls back to copy+unlink (not atomic, but correct) only on that specific
 * error; any OTHER failure (permissions, disk full, etc.) still propagates
 * — see `finalizeBrowserCaptures`'s doc comment on why this function does
 * NOT swallow failures generally.
 */
function moveFileCrossDeviceSafe(sourcePath: string, destPath: string): void {
	try {
		renameSync(sourcePath, destPath);
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code !== "EXDEV") {
			throw err;
		}
		copyFileSync(sourcePath, destPath);
		unlinkSync(sourcePath);
	}
}

/**
 * Moves each run's workspace-temp HAR/storageState (see
 * `recordOneRunWithOptionalHar`) to sit NEXT TO the final scenario file,
 * and rewrites that run's already-stamped `environment.network` (which
 * `captureRuns` populated with `finalHarPath`/`finalStorageStatePath`
 * PLACEHOLDER filenames, since `outPath` isn't known until here) to the
 * real relative filenames. `har_path`/`storage_state_path` MUST be relative
 * to the scenario file's own directory (format.ts's
 * `ScenarioBrowserNetworkDriver` doc comment) — both files are written
 * into `dirname(outPath)`, so a bare filename (no directory component)
 * satisfies that contract directly.
 *
 * Uses `moveFileCrossDeviceSafe` (above) rather than a bare `renameSync` —
 * see that function's doc comment for why a cross-filesystem move is a real
 * possibility here, not a theoretical one. Any failure OTHER than `EXDEV`
 * still propagates uncaught from this function — this is deliberately NOT
 * wrapped in a try/catch the way `redactHarFileBestEffort` is, because
 * unlike that function's caller (`release()`, which must never let HAR
 * bookkeeping crash a browser teardown), a failure moving the HAR here
 * means this run's `environment.network` is about to claim a `har_path`
 * that doesn't exist at the claimed location — exactly the failure
 * `resolveBrowserEvidence`'s pre-flight gate exists to catch, but catching
 * it HERE instead is strictly better: it fails at record time, immediately,
 * with a clear cause, instead of at some future replay attempt.
 *
 * A run whose `environment.network.driver` is `recorded-http` (no
 * `browserCapture`, or one that never actually flushed usable HAR/
 * storageState — see `resolveRunEnvironment`) is left untouched: there is
 * nothing to move for it.
 */
function finalizeBrowserCaptures(
	runs: ScenarioRun[],
	browserCaptures: CaptureRunsResult["browserCaptures"],
	outPath: string,
): void {
	const scenarioDir = dirname(outPath);
	// The scenario file itself is written later (writeScenarioAtomically, which
	// does its own mkdir), so on a first-ever capture for this connector the
	// destination directory does not exist yet and the moves below would fail
	// with ENOENT. Observed live: a fresh worktree's first `--record-har` reddit
	// capture crashed here after both runs had already succeeded, losing the
	// whole capture. Earlier runs only survived because `runs/<connector>/` had
	// been created by a previous non-HAR capture.
	mkdirSync(scenarioDir, { recursive: true });
	const outBaseName = basename(outPath).replace(JSON_EXTENSION_RE, "");
	runs.forEach((run, index) => {
		const capture = browserCaptures[index];
		const network = run.environment?.network;
		if (!(capture && network && network.driver === "recorded-browser")) {
			return;
		}
		const harFileName = `${outBaseName}.run${String(index + 1)}.har`;
		const storageStateFileName = `${outBaseName}.run${String(index + 1)}.storage-state.json`;
		moveFileCrossDeviceSafe(capture.harPath, join(scenarioDir, harFileName));
		moveFileCrossDeviceSafe(
			capture.storageStatePath,
			join(scenarioDir, storageStateFileName),
		);
		network.har_path = harFileName;
		network.storage_state_path = storageStateFileName;
	});
}

interface BuiltScenario {
	declarationDigest: string | undefined;
	evidenceClass: ScenarioEvidenceClass;
	evidenceReason: string;
	providerContact: ScenarioProviderContact;
	scenario: ConnectorScenario;
	sourceDigest: string | undefined;
}

/** Grounds evidence in what was actually observed (FIX 1) and assembles the
 *  final `ConnectorScenario`. Split out of `main` purely to stay under this
 *  package's cognitive-complexity lint ceiling. */
function buildScenario(
	args: CliArgs,
	captureResult: CaptureRunsResult,
	resolved: {
		manifestPath: string | undefined;
		connectorDir: string | undefined;
		usedEntrypointOverride: boolean;
	},
	capturedAt: string,
	connectorSettings: CapturedConnectorSettings,
): BuiltScenario {
	const { runs, complete, normalizerNames, browserCaptures } = captureResult;
	const allInteractions = runs.flatMap((r) => r.interactions);
	// Only a run `resolveRunEnvironment` actually promoted to recorded-browser
	// (harFlushed, harEntryCount > 0, storageStateFlushed all held) counts
	// here — a capture attempt that produced nothing usable keeps that run's
	// true driver, recorded-http, and must not contribute a HAR this label
	// never actually backed.
	const recordedBrowserCaptures = runs
		.map((run, index) => ({
			driver: run.environment?.network?.driver,
			capture: browserCaptures[index],
		}))
		.filter(
			(
				entry,
			): entry is {
				driver: "recorded-browser";
				capture: BrowserCaptureArtifact;
			} => entry.driver === "recorded-browser" && entry.capture !== undefined,
		)
		.map((entry) => entry.capture);
	const providerContact = computeProviderContact(
		allInteractions,
		recordedBrowserCaptures,
	);
	const evidenceClass = computeEvidenceClass(
		resolved.usedEntrypointOverride,
		providerContact,
	);
	const evidenceReason = evidenceClassReason(
		resolved.usedEntrypointOverride,
		providerContact,
	);

	const declarationDigest = resolved.manifestPath
		? declarationDigestFor(resolved.manifestPath)
		: undefined;
	const sourceDigest = resolved.connectorDir
		? sourceDigestFor(resolved.connectorDir)
		: undefined;
	const hasCapturedWith =
		declarationDigest !== undefined || sourceDigest !== undefined;

	const scenario: ConnectorScenario = {
		format: SCENARIO_FORMAT,
		connector: {
			id: args.connector,
			tool_version: RECORDER_TOOL_VERSION,
			// DEPRECATED-BUT-TOLERATED top-level digests, kept for scenarios/tools
			// that still read them directly — see format.ts's
			// `ScenarioConnectorRef.declaration_digest`/`source_digest` doc
			// comments. `captured_with` below is the field scenario-verify's FIX D
			// report/require-capture-source logic actually reads.
			...(declarationDigest ? { declaration_digest: declarationDigest } : {}),
			...(sourceDigest ? { source_digest: sourceDigest } : {}),
			...(hasCapturedWith
				? {
						captured_with: {
							...(declarationDigest
								? { declaration_digest: declarationDigest }
								: {}),
							...(sourceDigest ? { source_digest: sourceDigest } : {}),
						},
					}
				: {}),
		},
		connector_settings: { env: connectorSettings.env },
		capture: {
			captured_at: capturedAt,
			evidence_class: evidenceClass,
			privacy_class: "local-only",
			recorder_version: "scenario-record-v1",
			complete,
			provider_contact: providerContact,
		},
		...(normalizerNames.size > 0
			? {
					normalizers: [...normalizerNames].map((param) => ({
						param,
						reason: "credential",
					})),
				}
			: {}),
		runs,
	};

	return {
		scenario,
		providerContact,
		evidenceClass,
		evidenceReason,
		declarationDigest,
		sourceDigest,
	};
}

/** Prints the stdout summary block after the scenario file is written. Split
 *  out of `main` purely to stay under this package's cognitive-complexity
 *  lint ceiling. */
function printCaptureSummary(outPath: string, built: BuiltScenario): void {
	const {
		scenario,
		providerContact,
		evidenceClass,
		evidenceReason,
		declarationDigest,
		sourceDigest,
	} = built;
	const { runs, capture } = scenario;
	const interactionCount = runs.reduce(
		(sum, r) => sum + r.interactions.length,
		0,
	);
	const userInteractionCount = runs.reduce(
		(sum, r) => sum + (r.user_interactions?.length ?? 0),
		0,
	);
	const normalizerText = scenario.normalizers?.length
		? scenario.normalizers.map((n) => n.param).join(", ")
		: "(none)";

	process.stdout.write(`\nwrote scenario to: ${outPath}\n`);
	process.stdout.write(`runs captured: ${runs.length}\n`);
	process.stdout.write(`interactions recorded: ${interactionCount}\n`);
	process.stdout.write(`user_interactions recorded: ${userInteractionCount}\n`);
	process.stdout.write(`normalizers: ${normalizerText}\n`);
	process.stdout.write(`complete: ${String(capture.complete)}\n`);
	// P1-2 (repair wave 3A, formerly FIX 3's "non-loopback honesty"):
	// `non_loopback_contact_observed` observes non-loopback contact, not a
	// verified provider identity — the printed line must not imply more than
	// the mechanics prove (no authority allowlist/authenticity check runs
	// today). synthetic-spike's line is unaffected: it isn't the claim this
	// fix is about.
	const evidenceClassLine =
		evidenceClass === "non_loopback_contact_observed"
			? "non_loopback_contact_observed (remote contact proven; provider authority policy not yet enforced - derived-from-real is withheld until it is)"
			: evidenceClass;
	process.stdout.write(
		`evidence_class: ${evidenceClassLine} — ${evidenceReason}\n`,
	);
	process.stdout.write(
		`provider_contact: authorities=[${providerContact.authorities.join(", ")}] completed_requests=${String(
			providerContact.completed_requests,
		)} loopback_only=${String(providerContact.loopback_only)} observed=${String(providerContact.observed)}\n`,
	);
	process.stdout.write(
		`declaration_digest: ${declarationDigest ?? "(none — no bound manifest, e.g. --entrypoint override)"}\n`,
	);
	process.stdout.write(
		`source_digest: ${sourceDigest ?? "(none — no bound connector directory, e.g. --entrypoint override)"}\n`,
	);
}

function printRawObservationSummary(summary: RawObservationSummary): void {
	process.stdout.write(
		"\nauthor advisory: raw RECORD differences across capture runs\n",
	);
	for (const stream of summary.streams) {
		process.stdout.write(
			`  ${stream.stream}: ${stream.status} (${String(stream.comparedIdentities)} repeated identities; sample limit ${String(stream.sampleLimit)}, retained ${String(stream.sampledIdentities)}, truncated ${String(stream.truncated)})\n`,
		);
		if (stream.rawChangedFields.length > 0) {
			process.stdout.write(
				`    raw changed fields: ${stream.rawChangedFields.map(({ field, identities }) => `${field} (${String(identities)})`).join(", ")}\n`,
			);
		}
		if (stream.rawUnnamedFieldIdentities > 0) {
			process.stdout.write(
				`    raw changes in unnamed or undeclared fields: ${String(stream.rawUnnamedFieldIdentities)} identity/identities\n`,
			);
		}
		if (stream.projectedChangedFields.length > 0) {
			process.stdout.write(
				`    changed after declared comparison exclusions: ${stream.projectedChangedFields.map(({ field, identities }) => `${field} (${String(identities)})`).join(", ")}\n`,
			);
		}
		if (stream.projectedUnnamedFieldIdentities > 0) {
			process.stdout.write(
				`    projected changes in unnamed or undeclared fields: ${String(stream.projectedUnnamedFieldIdentities)} identity/identities\n`,
			);
		}
	}
	process.stdout.write(
		`  total identity limit: ${String(summary.identityLimit)}; generic unknown-stream bucket limit: ${String(summary.unknownStreamSampleLimit)}; truncation: ${String(summary.truncated)}\n`,
	);
	process.stdout.write(
		"  comparison exclusions apply only to declared top-level keys; nested-path exclusions are not supported.\n",
	);
	for (const limitation of summary.limitations) {
		process.stdout.write(`  limitation: ${limitation}\n`);
	}
}

/** Says when a recording lacks, or may lack, requests of a popup window. */
export function printMissedRequests(harPath: string): void {
	let text = "";
	try {
		text = readFileSync(harPath, "utf8");
	} catch {
		// No text to parse: reads as not checked.
	}
	const { missed, notChecked } = popupCheckInHar(text);
	if (missed.length === 0 && !notChecked) {
		return;
	}
	if (missed.length > 0) {
		process.stdout.write(
			"  THIS RECORDING IS INCOMPLETE. A window that the site opened asked for these, and the recording does not hold them. " +
				"A replay that needs them will fail. The window can have asked for more than these.\n" +
				missed.map((url) => `    ${url}\n`).join(""),
		);
	}
	if (notChecked) {
		process.stdout.write(
			"  THIS RECORDING COULD NOT BE CHECKED for all requests of windows that the site opened. It may be incomplete.\n",
		);
	}
	process.stdout.write(
		"  Why: another program is attached to the same browser and can let a window go on before the recorder is ready. " +
			"Recording again can miss it again.\n",
	);
}

/**
 * Prints where each run's HAR/storageState landed (or, honestly, that
 * `--record-har` produced nothing usable for that run) and exactly what
 * this recorder redacted from the HAR — the report this task's brief
 * requires ("print where the HAR landed and what was redacted"). Silent
 * (prints nothing) when no run declares `recorded-browser` — a normal,
 * non-`--record-har` invocation's output is unaffected.
 */
function printBrowserCaptureSummary(
	outPath: string,
	runs: ScenarioRun[],
): void {
	const browserRuns = runs
		.map((run, index) => ({ run, index }))
		.filter(
			({ run }) => run.environment?.network?.driver === "recorded-browser",
		);
	if (browserRuns.length === 0) {
		return;
	}
	const scenarioDir = dirname(outPath);
	process.stdout.write("\nbrowser HAR capture:\n");
	for (const { run, index } of browserRuns) {
		const network = run.environment?.network;
		if (network?.driver !== "recorded-browser") {
			continue;
		}
		process.stdout.write(
			`  run ${String(index + 1)}: HAR=${join(scenarioDir, network.har_path)} ` +
				`(${String(network.har_entry_count)} entries) storageState=${join(scenarioDir, network.storage_state_path)}\n`,
		);
		printMissedRequests(join(scenarioDir, network.har_path));
	}
	process.stdout.write(
		"  redacted from the HAR: Cookie/Set-Cookie headers, Authorization headers, x-csrf-token/x-xsrf-token headers, " +
			"HAR cookies[] entries (both request and response sides), and form-encoded POST fields whose name looks like a " +
			"credential (password/secret/token/otp/pin) — header/cookie NAMES are kept, values replaced with a placeholder.\n",
	);
	process.stdout.write(
		"  NOT redacted: response/request BODY content (JSON bodies, non-form POST data) and the storageState file, " +
			"which is deliberately UNREDACTED (a session cookie's value IS the credential replay needs) — see " +
			"src/browser-launch.ts's `storageStateRecording` doc comment. Treat both HAR and storageState files as " +
			"capture.privacy_class: local-only; never share or commit either without a manual scrub pass.\n",
	);
}

/**
 * FIX B: writes the final scenario JSON atomically — a tmp file in the SAME
 * directory as `outPath` (so the subsequent rename is on the same
 * filesystem and therefore atomic, not a cross-device copy), mode 0600
 * throughout (set at write time so there is never a window where the file
 * exists world/group-readable), then `renameSync` over `outPath`. A crash or
 * kill mid-write leaves at most a stray `.tmp-*` file, never a
 * truncated/partial `outPath`.
 */
function writeScenarioAtomically(outPath: string, contents: string): void {
	const dir = dirname(outPath);
	mkdirSync(dir, { recursive: true });
	const tmpPath = join(
		dir,
		`.tmp-${String(process.pid)}-${String(Date.now())}-${basename(outPath)}`,
	);
	writeFileSync(tmpPath, contents, { mode: 0o600 });
	// writeFileSync's mode option only applies at file CREATION; if outPath
	// (or, defensively, this fresh tmp file for some platform-specific reason)
	// pre-existed with looser permissions, force 0600 explicitly rather than
	// trusting the create-time mode.
	chmodSync(tmpPath, 0o600);
	renameSync(tmpPath, outPath);
}

/**
 * Presence guard for a connector's manifest-declared import directory, applied
 * BEFORE capture so an empty or mis-pointed directory fails with a diagnosis
 * instead of recording a scenario that proves nothing. See
 * src/scenario/filesystem-input.ts.
 *
 * Unset is allowed here — the connector then reads its own default location,
 * which is normal production behavior — but replay can only bind a directory
 * named by the variable, so this says so up front rather than at verify time.
 * Returns false when capture must not proceed.
 */
function reportFilesystemInputForRecord(args: CliArgs): boolean {
	if (args.entrypoint) {
		return true;
	}
	const declared = readDeclaredFilesystemInput(readManifest(args.connector));
	if (declared === undefined) {
		return true;
	}
	if (!process.env[declared.envVar]?.trim()) {
		process.stdout.write(
			`filesystem input: ${declared.envVar} not set - the connector will read its default location, ` +
				`and scenario-verify will require ${declared.envVar} pointing at the same input\n`,
		);
		return true;
	}
	try {
		const input = resolveFilesystemInput(args.connector, declared, process.env);
		process.stdout.write(
			`filesystem input: ${input.envVar}=${input.path} (${String(input.acceptedFileCount)} input file(s))\n`,
		);
		return true;
	} catch (err) {
		if (err instanceof FilesystemInputError) {
			process.stderr.write(`[scenario-record] FATAL: ${err.message}\n`);
			return false;
		}
		throw err;
	}
}

/**
 * Captures the connector tuning knobs this recording runs with (see
 * src/scenario/connector-settings.ts) and says which ones were captured, and
 * which namespace variables were set but not captured (names only, never
 * values), so the operator knows replay needs those set by hand.
 */
function captureConnectorSettingsForRecord(
	args: CliArgs,
): CapturedConnectorSettings {
	const policy = connectorSettingsPolicy(
		args.connector,
		args.entrypoint ? undefined : readManifest(args.connector),
	);
	const settings = captureConnectorSettings(policy, process.env);
	const capturedText =
		settings.env.length === 0
			? "(none set)"
			: settings.env.map(([name, value]) => `${name}=${value}`).join(", ");
	process.stdout.write(`connector settings captured: ${capturedText}\n`);
	if (settings.uncaptured.length > 0) {
		process.stdout.write(
			`connector settings NOT captured (credential, location or non-knob value): ${settings.uncaptured.join(", ")} - scenario-verify does not set these; if one changes what the connector requests, set it the same way when replaying\n`,
		);
	}
	return settings;
}

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	let resolved: ResolvedConnector;
	try {
		resolved = resolveConnector(args);
	} catch (err) {
		// filterStreamsByName's unknown-stream-name error — fail before
		// spawning anything, same as every other pre-flight arg-validation
		// failure (e.g. Unknown connector, above).
		const message = err instanceof Error ? err.message : String(err);
		process.stderr.write(`[scenario-record] FATAL: ${message}\n`);
		process.exitCode = 1;
		return;
	}
	const {
		connectorPath,
		streams,
		usedEntrypointOverride,
		manifestPath,
		connectorDir,
	} = resolved;
	const answers = {
		...parseAnswerFlags(args.answers),
		...(args.answersFile ? loadAnswersFile(args.answersFile) : {}),
	};
	const isTty = Boolean(process.stdin.isTTY);

	// FIX A (record side): recording deliberately does NOT use network
	// isolation — it needs the live network to talk to the connector's real
	// upstream. Said explicitly rather than left implicit, so the honesty
	// this repair wave is about (never silently claiming a stronger isolation
	// guarantee than what actually happened) also covers the one CLI that
	// intentionally has none.
	process.stdout.write("recording network: live (unisolated by design)\n");
	if (!reportFilesystemInputForRecord(args)) {
		process.exitCode = 1;
		return;
	}
	const connectorSettings = captureConnectorSettingsForRecord(args);

	// FIX B: every generated preload/capture file for this invocation lives
	// inside this single 0700 workspace, cleaned up here in `finally` on EVERY
	// terminal path — success, a captureRuns failure (complete:false, still
	// returns normally), and anything thrown before either.
	const workspace = createScenarioEvidenceWorkspace();
	try {
		const captureResult = await captureRuns(
			args,
			connectorPath,
			streams,
			{
				answers,
				isTty,
				persistOtp: args.persistOtp,
				timeoutSeconds: args.timeoutSeconds,
			},
			workspace,
		);
		const capturedAt = new Date().toISOString();
		const built = buildScenario(
			args,
			captureResult,
			{ manifestPath, connectorDir, usedEntrypointOverride },
			capturedAt,
			connectorSettings,
		);

		const outPath = args.out
			? resolve(args.out)
			: defaultOutPath(args.connector, capturedAt);
		// Move any workspace-temp HAR/storageState next to the scenario file and
		// rewrite each affected run's environment.network to the final
		// scenario-relative filenames — MUST happen before writeScenarioAtomically
		// below serializes `built.scenario.runs`, since finalizeBrowserCaptures
		// mutates those run objects in place (the placeholder filenames
		// `captureRuns`/`resolveRunEnvironment` stamped are not the real ones
		// until outPath's directory is known).
		finalizeBrowserCaptures(
			built.scenario.runs,
			captureResult.browserCaptures,
			outPath,
		);
		writeScenarioAtomically(
			outPath,
			`${JSON.stringify(built.scenario, null, 2)}\n`,
		);

		printCaptureSummary(outPath, built);
		printRawObservationSummary(captureResult.rawObservationSummary);
		printBrowserCaptureSummary(outPath, built.scenario.runs);

		if (captureResult.complete) {
			process.stdout.write(
				`\nrecorded_replay candidate scenario captured ${capturedAt} (candidate oracle - see packages/polyfill-connectors/docs/connector-authoring-guide.md#92-scenario-replay-evidence-claimjson)\n`,
			);
			process.exitCode = 0;
			return;
		}

		process.stderr.write(
			"\nRECORDING INCOMPLETE — capture.complete=false. This scenario is NOT a trustworthy replay fixture; do not use it to claim a verified replay.\n",
		);
		process.exitCode = 1;
	} finally {
		cleanupScenarioEvidenceWorkspace(workspace);
	}
}

// Only run when this module is the process entrypoint (`tsx bin/scenario-
// record.ts ...`), not when it's `import`ed for its pure/testable exports —
// mirrors `bin/connector-dev.ts`'s identical guard (see that file's doc
// comment for the full rationale): before this guard,
// `bin/scenario-cli.test.ts`'s direct unit-import of
// `createInactivityWatchdog` ran the ENTIRE CLI as a side effect of module
// load (including `usageAndExit(2)` on the test process's own argv). Every
// existing subprocess-driven test already runs this file as the real
// entrypoint via `spawnSync(..., ["--import", "tsx", RECORD_CLI_PATH,
// ...])`, so `process.argv[1]` is that exact path in every case that
// matters — this guard changes nothing for them.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
	main().catch((err: unknown) => {
		// FIX 2: a watchdog kill is a diagnosed verdict — the subprocess was
		// observed to be genuinely inactive for the whole window — not a crash
		// in this CLI's own code, so it prints plainly (no stack), mirroring
		// `bin/scenario-verify.ts`'s `ScenarioValidationError` plain-verdict
		// pattern at this same catch site.
		if (err instanceof WatchdogTimeoutError) {
			process.stderr.write(`${err.message}\n`);
			process.exitCode = 1;
			return;
		}
		const message =
			err instanceof Error ? (err.stack ?? err.message) : String(err);
		process.stderr.write(`[scenario-record] FATAL: ${message}\n`);
		process.exitCode = 1;
	});
}
