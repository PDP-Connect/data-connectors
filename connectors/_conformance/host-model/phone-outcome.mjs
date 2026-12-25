// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The phone's own code, passed on as it is. It goes through this file so that
 * the package type check does not read it: it has an unused line, which that
 * check refuses, and any edit to it ships in every connector.
 */
export { CollectionOutcome } from "../../../scripts/pageshim/collection-outcome.ts";
