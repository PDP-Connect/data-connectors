// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { streamCsvRows } from "./parsers.ts";

async function records(parts: readonly string[]) {
  const rows: string[][] = [];
  const result = await streamCsvRows((async function* () { yield* parts; })(), row => { rows.push(row); });
  return { rows, result };
}

test("an escaped quote split across chunks keeps the quoted text and next row", async () => {
  const actual = await records(['Activity ID,Activity Name\n1,"A"', '"B"\n2,Other\n']);
  assert.deepEqual(actual, { rows: [['Activity ID','Activity Name'], ['1','A"B'], ['2','Other']], result: { rowCount: 3 } });
});

test("a closing quote at a chunk boundary keeps the following column and row", async () => {
  const actual = await records(['Activity ID,Activity Name,Distance\n1,"Run"', ',5\n2,Walk,2\n']);
  assert.deepEqual(actual, { rows: [['Activity ID','Activity Name','Distance'], ['1','Run','5'], ['2','Walk','2']], result: { rowCount: 3 } });
});

test("a bare CR at a chunk boundary keeps the first byte of the next row", async () => {
  const actual = await records(['Activity ID,Activity Name\r', '1,Run\r', '2,Walk\r']);
  assert.deepEqual(actual, { rows: [['Activity ID','Activity Name'], ['1','Run'], ['2','Walk']], result: { rowCount: 3 } });
});
