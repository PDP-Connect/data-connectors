// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `connectors/uber/fixtures/scrubbed/pilot-real-shape/records/` holds
 * synthetic-but-shape-real `trips` and `receipts` rows (provenance.json:
 * `synthetic`). Per packages/polyfill-connectors/docs/connector-authoring-guide.md
 * ("The `pilot-real-shape` fixture"), no owner row is committed here.
 *
 * The rows keep the field shapes, null/non-null pattern and value formats of
 * the rows they replaced, which an earlier header described as scrubbed from
 * a live 2026-09-22 capture: mixed currency-prefix formats, integer-kilometre
 * and float-mile distances, receipts with and without a parsed total. Every
 * timestamp, amount, distance and duration is invented; ids, addresses and
 * driver names are `[REDACTED_*]` placeholders. Status, product type,
 * currency code and fare-breakdown labels are platform vocabulary.
 *
 * This is a schema-drift lock. It establishes no live-account result.
 */

import { registerPilotFixtureTests } from "../../packages/polyfill-connectors/src/pilot-fixture-test-helper.ts";
import { validateRecord } from "./schemas.ts";

registerPilotFixtureTests({ connector: "uber", validateRecord });
