// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** A whole-inventory report requires a scope with no selection options. */
export function isUnrestrictedInventoryScope(scope: object): boolean {
	return Object.entries(scope).every(
		([key, value]) => key === "name" || value === undefined,
	);
}
