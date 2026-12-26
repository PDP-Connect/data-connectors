// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import test from "node:test";
import { manifestPath } from "./connector-paths.ts";

interface UploadManifest {
  runtime_requirements?: { environment_variables?: string[] };
  setup?: {
    modality?: string;
    manual_or_upload?: {
      label?: string;
      acquisition_methods?: { label?: string; detail?: string }[];
      import_dir_env_var?: string;
    };
  };
}

// These connectors read files a person exports from another app and drops in
// an import folder, so the app can tell the person what to export and where
// to put it. They name no `modality`: that would switch the app to uploads
// and away from the folder that a connected source already reads.
const FOLDER_VARIABLES: Record<string, string> = {
  apple_photos: "APPLE_PHOTOS_EXPORT_DIR",
  google_takeout: "GOOGLE_TAKEOUT_DIR",
  twitter_archive: "TWITTER_ARCHIVE_DIR",
  ical: "ICAL_IMPORT_DIR",
};

for (const [connector, variable] of Object.entries(FOLDER_VARIABLES)) {
  test(`${connector} tells a person what to export and where to put it`, () => {
    const manifest = JSON.parse(readFileSync(manifestPath(connector), "utf8")) as UploadManifest;
    assert.ok(!("modality" in (manifest.setup ?? {})), "a source that already reads a folder keeps doing so");
    const upload = manifest.setup?.manual_or_upload;
    assert.ok(upload?.label, "names the kind of file a person drops in");
    const methods = upload?.acquisition_methods ?? [];
    assert.ok(methods.length > 0, "has at least one way to get the file");
    for (const method of methods) {
      assert.ok(method.label, "each way has a label");
      assert.ok(method.detail, "each way has plain steps");
    }
    assert.equal(upload?.import_dir_env_var, variable);
    assert.ok(
      manifest.runtime_requirements?.environment_variables?.includes(variable),
      `${variable} is a declared runtime variable`
    );
  });
}
