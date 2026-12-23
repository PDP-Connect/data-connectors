// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import { connectorsDir, manifestPath } from "./connector-paths.ts";

/** The streams whose records never change once collected, each with the reason. A server refuses a changed copy of these. */
const IMMUTABLE_EVENTS: Record<string, string> = {
  "claude_code/messages": "one line of a session log",
  "codex/messages": "one line of a session log",
  "github/events": "an entry in GitHub's event feed",
  "gmail/message_bodies": "the body of a message already sent",
  "google_takeout/search_history": "one past search",
  "signal/reactions": "one reaction as recorded",
  "twitter_archive/direct_messages": "one message in a downloaded archive",
  "whatsapp/messages": "one message in an exported chat",
};

interface Manifest {
  streams?: { name: string; semantics?: string }[];
}

test("every append_only stream has a reason why its records never change", () => {
  const declared = readdirSync(connectorsDir)
    .filter((name) => existsSync(manifestPath(name)))
    .flatMap((name) => {
      const { streams = [] }: Manifest = JSON.parse(readFileSync(manifestPath(name), "utf8"));
      return streams.filter(({ semantics }) => semantics === "append_only").map((stream) => `${name}/${stream.name}`);
    });
  assert.deepEqual(
    declared.sort(),
    Object.keys(IMMUTABLE_EVENTS).sort(),
    "Use mutable_state when a later sync can send the same record with different data; otherwise add the reason here."
  );
});
