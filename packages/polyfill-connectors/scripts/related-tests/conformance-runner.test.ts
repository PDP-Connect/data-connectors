// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { basename } from "node:path";
import test from "node:test";
import { checkTests } from "../conformance.ts";

test("conformance dispatches mixed test files and reports a failing child", () => {
  const calls: { args: string[]; exact: string | undefined }[] = [];
  let exitCode = 0;
  const record: NonNullable<Parameters<typeof checkTests>[2]> = (_cmd, args, options) => {
    assert.equal(options.stdio, "ignore");
    assert.ok(options.timeout > 0 && options.timeout <= 300_000);
    calls.push({ args, exact: options.env.PDPP_VITEST_EXACT_FILES });
    return { status: exitCode };
  };

  assert.equal(checkTests("groupme", undefined, record).verdict, "PASS");
  assert.equal(calls.length, 2, "GroupMe must run both native test lanes");
  assert.equal(calls[0]!.args[0], "--test");
  assert.ok(calls[0]!.args.some((arg) => arg.endsWith("/groupme/timestamp.test.ts")));
  assert.equal(basename(calls[1]!.args[0]!), "vitest.mjs");
  assert.ok(JSON.parse(calls[1]!.exact!).includes("connectors/groupme/index.test.ts"));

  exitCode = 7;
  const failed = checkTests("gmail", undefined, record);
  assert.equal(calls[2]!.args[0], "--test");
  assert.ok(calls[2]!.args.some((arg) => arg.endsWith("/gmail/integration.test.ts")));
  assert.equal(failed.verdict, "FAIL");
  assert.match(failed.detail, /suite FAILS/);
  assert.equal(calls.length, 3);
});
