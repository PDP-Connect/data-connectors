// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkConnectorUpdates, formatResult } from "./check-connector-updates.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = join(repoRoot, "scripts", "check-connector-updates.mjs");
const CONNECTORS = [
  { manifest: "example", connectorKey: "example" },
  { manifest: "other", connectorKey: "other" },
];

function manifest(version, change = () => {}) {
  const doc = {
    connector_id: "example",
    connector_key: "example",
    display_name: "Example",
    version,
    source: { id: "https://example.invalid/source" },
    streams: [
      {
        name: "things",
        primary_key: ["id"],
        schema: {
          type: "object",
          properties: { id: { type: "string" }, label: { type: "string" } },
        },
      },
    ],
    setup: {
      modality: "api_key",
      credential_capture: {
        kind: "api_key",
        fields: [{ name: "token", secret: true }],
      },
    },
    capabilities: {
      auth: { required: ["token"] },
      record_identity: { fields: ["id"] },
    },
    runtime_requirements: { bindings: { network: { required: true } } },
  };
  change(doc);
  return doc;
}

/** A repository holding the given manifest states, one commit each. */
function makeRepo(states) {
  const dir = mkdtempSync(join(tmpdir(), "check-connector-updates-"));
  const git = (...args) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Connector Update Check Test");
  const commits = states.map((state, index) => {
    for (const [name, doc] of Object.entries(state)) {
      const path = join(dir, "connectors", name, "manifest.json");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, typeof doc === "string" ? doc : JSON.stringify(doc));
    }
    git("add", ".");
    git("commit", "--quiet", "--allow-empty", "-m", `state ${index}`);
    return git("rev-parse", "HEAD");
  });
  return { dir, commits };
}

async function check(repo, { before = 0, after = 1, previousCatalog = null } = {}) {
  return checkConnectorUpdates({
    before: repo.commits[before],
    after: repo.commits[after],
    cwd: repo.dir,
    connectors: CONNECTORS,
    previousCatalog,
    // The publish-selection rule has its own tests; here every connector
    // present at `after` counts as changed, which is the harder case.
    selectChanged: async () =>
      CONNECTORS.map(({ manifest: name, connectorKey }) => ({
        connector: connectorKey,
        manifest: name,
        version: "0.0.0",
      })),
  });
}

const BREAKING = [
  [
    "a removed stream",
    (doc) => {
      doc.streams = [];
    },
    "removed_streams",
  ],
  [
    "a removed field",
    (doc) => {
      delete doc.streams[0].schema.properties.label;
    },
    "removed_streams",
  ],
  [
    "a new required sign-in field",
    (doc) => {
      doc.setup.credential_capture.fields.push({ name: "account", secret: false });
    },
    "sign_in",
  ],
  [
    "wider runtime_requirements",
    (doc) => {
      doc.runtime_requirements.bindings.filesystem = { required: true };
    },
    "permissions",
  ],
  [
    "another primary_key",
    (doc) => {
      doc.streams[0].primary_key = ["label"];
    },
    "renames_records",
  ],
  [
    "another record_identity",
    (doc) => {
      doc.capabilities.record_identity = { fields: ["label"] };
    },
  ],
  [
    "another source identity",
    (doc) => {
      doc.source = { id: "https://example.invalid/other-source" };
    },
    "different_publisher",
  ],
];

for (const [name, change, reason] of BREAKING) {
  test(`${name} is refused without and accepted with a new main version`, async () => {
    const repo = makeRepo([
      { example: manifest("0.1.0") },
      { example: manifest("0.2.0", change) },
      { example: manifest("1.0.0", change) },
    ]);
    try {
      const refused = await check(repo);
      assert.equal(refused.refusals.length, 1, JSON.stringify(refused.results));
      assert.equal(refused.refusals[0].connector, "example");
      assert.equal(refused.refusals[0].oldVersion, "0.1.0");
      assert.equal(refused.refusals[0].newVersion, "0.2.0");
      if (reason) assert.ok(refused.refusals[0].reasons.includes(reason));
      assert.match(formatResult(refused.refusals[0]), /example 0\.1\.0 -> 0\.2\.0:/);

      const accepted = await check(repo, { after: 2 });
      assert.deepEqual(accepted.refusals, []);
      assert.ok(accepted.results[0].reasons.includes("new_major_version"));
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });
}

test("a harmless change is accepted as a small update", async () => {
  const repo = makeRepo([
    { example: manifest("0.1.0") },
    {
      example: manifest("0.1.1", (doc) => {
        doc.display_name = "Example, renamed for people";
      }),
    },
  ]);
  try {
    const { results, refusals } = await check(repo);
    assert.deepEqual(refusals, []);
    assert.deepEqual(results[0].reasons, []);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("a new connector is allowed", async () => {
  const repo = makeRepo([
    { other: manifest("0.1.0") },
    { other: manifest("0.1.0"), example: manifest("0.1.0") },
  ]);
  try {
    const { results, refusals } = await check(repo);
    assert.deepEqual(refusals, []);
    const added = results.find((entry) => entry.connector === "example");
    assert.equal(added.oldVersion, null);
    assert.equal(added.note, "new connector");
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("two refusals are both listed", async () => {
  const other = (version, change) => {
    const doc = manifest(version, change);
    doc.connector_id = "other";
    doc.connector_key = "other";
    return doc;
  };
  const repo = makeRepo([
    { example: manifest("0.1.0"), other: other("0.1.0") },
    {
      example: manifest("0.2.0", BREAKING[0][1]),
      other: other("0.2.0", BREAKING[3][1]),
    },
  ]);
  try {
    const { refusals } = await check(repo);
    assert.deepEqual(
      refusals.map((entry) => entry.connector).sort(),
      ["example", "other"],
    );
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("a manifest that cannot be read is refused", async () => {
  const repo = makeRepo([
    { example: manifest("0.1.0") },
    { example: "{ not json" },
  ]);
  try {
    const { refusals } = await check(repo);
    assert.equal(refusals.length, 1);
    assert.match(refusals[0].note, /not valid JSON/);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("a merged but never published update is compared with the last published manifest", async () => {
  const repo = makeRepo([
    { example: manifest("0.1.0") },
    { example: manifest("0.2.0", BREAKING[0][1]) },
  ]);
  try {
    const previousCatalog = {
      source_commit: repo.commits[0],
      connectors: [
        {
          connector_key: "example",
          latest: { version: "0.1.0" },
          versions: [{ version: "0.1.0" }],
        },
      ],
    };
    // Nothing changed in this push: the breaking update was merged
    // earlier and never published, so the two commits alone see nothing.
    const { refusals } = await checkConnectorUpdates({
      before: repo.commits[1],
      after: repo.commits[1],
      cwd: repo.dir,
      connectors: CONNECTORS,
      previousCatalog,
      selectChanged: async () => [],
    });
    assert.equal(refusals.length, 1);
    assert.equal(refusals[0].oldVersion, "0.1.0");
    assert.equal(refusals[0].newVersion, "0.2.0");

    // The same version already published is not judged again.
    previousCatalog.connectors[0].latest = { version: "0.2.0" };
    previousCatalog.connectors[0].versions.push({ version: "0.2.0" });
    const published = await checkConnectorUpdates({
      before: repo.commits[1],
      after: repo.commits[1],
      cwd: repo.dir,
      connectors: CONNECTORS,
      previousCatalog,
      selectChanged: async () => [],
    });
    assert.deepEqual(published.results, []);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

// The whole script against a fixture repository, mirroring
// check-publish-version-bumps.test.mjs: enough of the shared
// artifact-input surface for selectChangedConnectors to resolve.
function makeCliRepo() {
  const dir = mkdtempSync(join(tmpdir(), "check-connector-updates-cli-"));
  const git = (...args) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Connector Update Check Test");
  const write = (path, content) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  const writeState = (version, change) => {
    const doc = manifest(version, change);
    doc.connector_id = "oura";
    doc.connector_key = "oura";
    doc.brand = { icon: "icon.svg" };
    write("connectors/oura/manifest.json", JSON.stringify(doc));
    write(
      "connector-implementation-index.json",
      JSON.stringify({
        version: 1,
        connectors: [{ manifest: { connector_key: "oura", version } }],
      }),
    );
  };
  const commit = (message) => {
    git("add", ".");
    git("commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  };
  write("LICENSE", "license\n");
  write("NOTICE", "notice\n");
  write("package.json", "{}\n");
  write("package-lock.json", "{}\n");
  write("scripts/build-connector-oci-artifact.mjs", "builder\n");
  write("scripts/connector-host-runtime-contract.mjs", "contract\n");
  write("packages/connector-installer-core/package.json", "{}\n");
  write(
    "scripts/connector-publish-allowlist.mjs",
    `export const CONNECTOR_PUBLISH_INVENTORY = ${JSON.stringify([
      { manifest: "oura", connectorKey: "oura", exclusionReason: null },
    ])};\n`,
  );
  write("packages/polyfill-connectors/package.json", "{}\n");
  write("packages/polyfill-connectors/package-lock.json", "{}\n");
  write("connectors/oura/icon.svg", "oura icon\n");
  write(
    "packages/polyfill-connectors/src/runtime.ts",
    "export const runtime = 'before';\n",
  );
  write(
    "connectors/oura/index.ts",
    "import { runtime } from '../../packages/polyfill-connectors/src/runtime.ts'; export { runtime };\n",
  );
  writeState("0.1.0");
  const before = commit("before");
  return { dir, before, writeState, commit };
}

test("the script refuses a breaking small update and accepts a new main version", () => {
  const repo = makeCliRepo();
  const run = (after) =>
    spawnSync(process.execPath, [scriptPath], {
      cwd: repo.dir,
      encoding: "utf8",
      env: { PATH: process.env.PATH, BEFORE_SHA: repo.before, AFTER_SHA: after },
    });
  try {
    repo.writeState("0.2.0", BREAKING[0][1]);
    const refused = run(repo.commit("remove a stream as a small update"));
    assert.notEqual(refused.status, 0, refused.stdout);
    assert.match(refused.stderr, /oura 0\.1\.0 -> 0\.2\.0: removes a stream or a field/);

    repo.writeState("1.0.0", BREAKING[0][1]);
    const accepted = run(repo.commit("remove a stream with a new main version"));
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.match(accepted.stdout, /oura 0\.1\.0 -> 1\.0\.0:/);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});
