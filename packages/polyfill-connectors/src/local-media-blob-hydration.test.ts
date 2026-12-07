// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hydrateMediaBytes } from "./local-media-blob-hydration.ts";

for (const status of [500, 408, 429, "transport", 415] as const) {
  test(`local media classifies blob upload failure ${status}`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "local-media-retry-"));
    const filePath = join(root, "fixture.jpg");
    const previousToken = process.env.PDPP_BLOB_UPLOAD_TOKEN;
    const previousUrl = process.env.PDPP_RS_URL;
    process.env.PDPP_BLOB_UPLOAD_TOKEN = "fixture-token";
    process.env.PDPP_RS_URL = "https://fixture.example.test";
    t.after(async () => {
      if (previousToken === undefined) {
        delete process.env.PDPP_BLOB_UPLOAD_TOKEN;
      } else {
        process.env.PDPP_BLOB_UPLOAD_TOKEN = previousToken;
      }
      if (previousUrl === undefined) {
        delete process.env.PDPP_RS_URL;
      } else {
        process.env.PDPP_RS_URL = previousUrl;
      }
      await rm(root, { recursive: true, force: true });
    });
    await writeFile(filePath, "fixture photo");
    t.mock.method(globalThis, "fetch", () => {
      if (status === "transport") {
        return Promise.reject(new Error("fixture transport failure"));
      }
      return Promise.resolve(new Response(JSON.stringify({ error: "fixture failure" }), { status }));
    });
    const result = await hydrateMediaBytes({
      connectorId: "fixture",
      filePath,
      fileName: "fixture.jpg",
      maxBytes: 1024,
      stream: "photos",
    });
    assert.equal(result.hydrationStatus, "failed");
    assert.equal(Reflect.get(result, "retryable"), status === 415 ? undefined : true);
  });
}
