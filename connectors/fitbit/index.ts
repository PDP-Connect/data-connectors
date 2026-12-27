#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Fitbit connector (v0.1.0): file-based.
 *
 * Auth: none. This reads the Fitbit data an owner exports with Google
 * Takeout (takeout.google.com, selecting the Fitbit product, which may be
 * listed as Google Health), as the ZIP file or files Takeout produces. When
 * the import folder holds several exports, only the newest is read. It needs
 * no developer program and no Google credential, and nothing here makes a
 * network request.
 *
 * DO NOT AUTOMATE THE REQUEST OR THE DOWNLOAD. `manual_or_upload` is
 * load-bearing. Google's Terms of Service (https://policies.google.com/terms,
 * effective 30 July 2026) forbid "using automated means to access content
 * from any of our services in violation of the machine-readable instructions
 * on our web pages (for example, robots.txt files that disallow crawling,
 * training, or other activities)", and https://takeout.google.com/robots.txt
 * disallows every path under `/u/` and every path containing `/_/`, which
 * is where Takeout works. Takeout is the route Google provides;
 * driving it, or fetching the export on the owner's behalf, is not. The
 * owner's manual step is the compliance boundary.
 *
 * CONFORMANCE EXEMPTIONS. There is no network surface, so this connector is
 * permanently exempt from the reachability probe, and mock-mutation reports
 * UNKNOWN for it by design (CONNECTOR-CHECKLIST.md, exemption rule).
 *
 * Streams, each read from the legacy files in the export's
 * `Global Export Data/` folder:
 *   - activities            one record per exercise log (exercise-<N>.json)
 *   - daily_summaries       one record per local day with a reading
 *                           (steps-, distance-, lightly_active_minutes-,
 *                           moderately_active_minutes-, very_active_minutes-
 *                           and resting_heart_rate-<date>.json, plus the one
 *                           `timezone` cell of Your Profile/Profile.csv)
 *   - sleep                 one record per sleep log, naps included
 *                           (sleep-<date>.json, joined with the overall score
 *                           in Sleep Score/sleep_score.csv)
 * The Google-era `*_GoogleData` CSV folders are never read; they are only
 * noticed, to tell a changed layout from an upload that is not a Fitbit
 * export.
 *
 * COVERAGE. Each requested stream ends with one plain-words PROGRESS line
 * carrying the records delivered as `count`, and one `coverage` diagnostic
 * on stderr saying what it covered and why it stops there: status, reason,
 * records delivered, the fields the export never carried or could not be
 * read, and the requested and covered windows (collect.ts). A stream that
 * skipped anything also gets a SKIP_RESULT with a recovery hint.
 *
 * REPEAT IMPORTS. Every export is a full-history snapshot of data Fitbit
 * recomputes and owners edit, so every import re-reads the whole of it. Ids
 * are stable (Fitbit's log ids, or the date), so a later export replaces an
 * earlier one record for record. The one saved position is each stream's
 * last saved export time (a STATE cursor of `exported_at`,
 * plus daily per-kind month bitmasks): an export older than that is refused
 * whole, so it cannot turn corrected records back. The same export again
 * stays allowed, and an explicit full refresh ignores any saved place and
 * takes any export. The place is written only after everything it covers
 * was sent, so a run stopped half-way does not move it.
 *
 * TIME WINDOWS. A requested window is applied to `start_time` for
 * activities, a UTC instant compared to each bound as an instant, and to
 * `date` for the daily streams, Fitbit's local calendar day compared to
 * full-date bounds (Collection Profile §5.1). A stream whose bound is not of
 * its field's type is withheld by the runtime with SKIP_RESULT
 * `scope_not_supported`. The coverage line counts only the records the
 * runtime keeps, and an unreadable row counts against it only when it could
 * fall inside the requested window. A changed layout and `fields_unavailable`
 * are judged over the whole export, inside the window or not. The runtime's
 * time gate and this connector's own reading of the window must agree
 * wherever no resource filter explains a difference: if they ever do not, the
 * coverage line would describe a window the reader did not get, so the run
 * fails with `time_range_semantics_changed` rather than carry on silently.
 *
 * THE LOCAL DAY. Steps and distance are exported as UTC minutes. Each minute
 * is placed on its local day in the profile's time zone, which is read, used
 * and dropped: it never leaves the clock that places the minutes. With no
 * usable zone, steps and distance are blank and named unreadable on every
 * day, rather than placed on a guessed day. A daily file that was not read in
 * full never gives a day's figure: on the days it placed rows on, and the
 * days its name places it over (from the day before its file-name date
 * through the next file's date), steps and distance are blank and named
 * unreadable, and a one-row field keeps the row read for that day or is
 * named unreadable where none was. Those records replace the ones an earlier
 * import stored for the same days; every other day keeps its values. The
 * daily files are padded past the export date, so a day more than one day
 * past the export's UTC date is a record only with a readable non-zero value.
 * The saved place also holds, for each kind of daily data, the days on which
 * an earlier export placed a row, using one 31-bit number per month. A day
 * missing a previously seen kind is withheld whole: a null would replace
 * the fuller stored day. Seven or more missing days of one kind are
 * reported as partial, naming the months and kind; fewer are held quietly.
 * A missing-only partial import proposes the union cursor, but hosts that
 * reject skipped-stream positions do not save it. A day never delivered is
 * sent as it is: a person may simply have no steps for it.
 * Nothing is guessed from neighbouring files. What is deleted in Fitbit
 * stays here: an export cannot prove it is whole, so something missing
 * from it never deletes a stored record.
 *
 * NAMES AND VALUES STAY HERE. No record, SKIP_RESULT, PROGRESS message,
 * diagnostic or error names a member, the upload, the import folder, a
 * scratch file, the time zone or any record value: messages are constant per
 * reason, progress is plain words and a count, a diagnostic names the
 * stream, a family's fixed key, fixed reason and status tokens and schema
 * field names and gives counts, dates and the requested bounds, and an error
 * is reported by its code alone.
 *
 * EXCLUDED. Location and its proxies (GPS files, route links, the profile's
 * place and time zone, every local time of day), identity (every other
 * profile cell, devices, the exercise's device source), free text (exercise
 * names the owner typed, the about-me text, journals), audit clocks, and
 * every reading out of scope (calories, floors, sedentary minutes, heart
 * rate through the day, HRV, SpO2, temperature, stress, readiness, VO2 max,
 * weight) are absent from every schema (schemas.ts). Absence from the schema
 * is the enforcement.
 */

import { runConnector } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { collectFitbit } from "./collect.ts";
import { validateRecord } from "./schemas.ts";

runConnector({
	name: "fitbit",
	validateRecord,
	collect: collectFitbit,
});
