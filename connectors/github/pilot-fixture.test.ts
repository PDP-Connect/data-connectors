// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { registerPilotFixtureTests } from "../../packages/polyfill-connectors/src/pilot-fixture-test-helper.ts";
import { validateRecord } from "./schemas.ts";

registerPilotFixtureTests({
	connector: "github",
	validateRecord,
	// These streams have a separate synthetic shape lock in
	// new-streams-shape.test.ts. Consolidate reviewed representative rows at
	// connectors/github/fixtures/scrubbed/pilot-real-shape/records/ before
	// removing the exemptions. Current authoring rules permit synthetic
	// pilot rows; this schema check does not require or establish a live run.
	exemptStreams: {
		pinned_repositories:
			"separate synthetic shape lock; consolidate a canonical pilot row from new-streams-shape.test.ts",
		organizations:
			"separate synthetic shape lock; consolidate a canonical pilot row from new-streams-shape.test.ts",
	},
});
