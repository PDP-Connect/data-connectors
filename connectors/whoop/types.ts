// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { z } from "zod";
import type { cyclesResponseSchema } from "./schemas.ts";

export interface WhoopFetchResult {
	invalidJson?: boolean;
	json: unknown;
	status: number;
}

export type WhoopCycleRecord = z.infer<typeof cyclesResponseSchema>[number];

export interface WhoopProfileSource {
	birthday?: string | null | undefined;
	created_at?: string | undefined;
	fitness_level?: string | null | undefined;
	gender: string | null;
	height: number | null;
	timezone_offset: string;
	unit_system: string;
	updated_at?: string | undefined;
	user_id: number;
	weight: number | null;
}

export interface WhoopAccountSource {
	created_at?: string | undefined;
	email: string;
	id: number;
	type: string;
	user_id: number;
	username: string;
}

export interface WhoopUserSource {
	city?: string | null | undefined;
	country?: string | null | undefined;
	first_name: string;
	id: number;
	last_name: string;
}

export interface WhoopBioDataSource {
	max_heart_rate: number;
	min_heart_rate?: number | null | undefined;
	resting_heart_rate: number;
}

export interface WhoopBootstrap {
	account: WhoopAccountSource;
	bio_data?: WhoopBioDataSource | null | undefined;
	membership: { in_effect: boolean; status: string };
	profile?: WhoopProfileSource | null | undefined;
	user: WhoopUserSource;
}
