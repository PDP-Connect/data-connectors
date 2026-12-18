# data-connectors: deployed entry and PDPP Core role map

Product: PDP-Connect/data-connectors at `origin/main` 308abe370f3c4a799c06444a5e393a4c9d8f4903 (no integration
branch is newer: the newest, `integration/full-history-1207`, is from 2026-12-08). Suite: PDP-Connect/pdpp
`after/thin-suite-1212` 674ebef1a2 merged with `after/publishers-1212` 3493125f4b (local merge, not pushed). The host
product is read at PDP-Connect/data-connect `origin/main` c3542053d7, read only with `git show`.

Paths below: `DCX/` is this repository; `DC/` is data-connect at c3542053d7.

## 1. Deployed entry

What people use: the DataConnect desktop app, or its server image `ghcr.io/pdp-connect/data-connect/core`
(`DC/README.md:7-54`). Both run the DataConnect reference server, and that server's runtime runs the connectors this
repository publishes. data-connectors itself starts no server and holds no account.

| Question | Answer in the deployed setup | Code and docs |
| --- | --- | --- |
| Which process starts the connectors | The DataConnect server's runtime. `runConnector` spawns one child process per run (`spawn(process.execPath, args, {detached: true, ...})`), writes one `START` on its stdin, reads its JSON Lines stdout, and closes stdin after `DONE`. The child is the installed connector: the esbuild bundle in the OCI code layer this repository publishes, verified at install. Inside the child, this repository's `runConnector` reads `START` and writes `RECORD`, `STATE`, `DONE` and the other messages. | `DC/reference-implementation/runtime/index.ts:2985` (runConnector), `:3267` (spawn), `:6037-6044` (stdin closed after DONE); `DC/reference-implementation/server/connector-install/index.ts:4-10` (install from ghcr); `DCX/scripts/build-connector-oci-artifact.mjs:16-24` (code layer); `DCX/packages/polyfill-connectors/src/connector-runtime.ts:993` (connector side), `:1033` (reads stdin), `:1896-1921` (emits RECORD, `op: "delete"` for a tombstone); protocol `DCX/docs/spec/collection-profile.md` section 4 (line 1085) and 5.2 (line 1249). |
| Which server receives their output | The same DataConnect server. Its runtime posts each run's records as NDJSON batches to its own resource server, `POST /v1/ingest/:stream`, with the run's connector and run ids. A second, narrower route (a terminal command on another computer, `pdpp-local-collector`, claude-code and codex only) posts to `/_ref/device-exporters/:deviceId/ingest-batches`. | `DC/reference-implementation/server/routes/rs-mutation.ts:1147` (ingest route); `DC/reference-implementation/runtime/index.ts` near `:4951` (the post); `DC/reference-implementation/server/routes/ref-device-exporters.ts:2448`; `DCX/packages/polyfill-connectors/bin/collector-runner.ts:9-16`. |
| How a grant or token reaches the runtime | No grant is involved in collection. The server issues a runtime owner token to its own runtime (`issueRuntimeOwnerToken`); that token stays in the runtime parent and never reaches the connector. The connector child gets only run-scoped values in its environment (`PDPP_CONNECTOR_ID`, `PDPP_RUN_ID`, `PDPP_RS_URL`, a run-scoped blob-upload token, and the connection's saved sign-in values). Grants appear later, when an app asks to read. | `DC/reference-implementation/runtime/index.ts:663-670` (owner token kept in the parent); `DC/reference-implementation/server/scheduler-manager-factory.ts:700`; `DC/src-tauri/src/unified.rs:109-115` (desktop owner credential). |
| Which steps the owner completes on screen | All on DataConnect's screens, none on a data-connectors screen. Server image only: open `/setup`, enter the setup token from the logs, choose a password. Then on Home: **Add a data source**, **Add {name}** (installs the connector), then one of: sign in to the platform in the opened browser window, paste a key, or upload an export file. Approval of an app happens later, when an app asks for access. | `DC/README.md:32-54`; `DC/apps/console/src/app/(console)/sources/add/connect-copy.ts:22-60` (read by an explorer, exact screen order not walked). |

Can the deployed entry run on fixtures? In part, and only for what this repository owns:

1. **The connector side of the run protocol, yes, for file-input connectors.** 16 of the 69 connectors in
   `connector-implementation-index.json` require no network or browser binding (`filesystem` only, e.g. `ical`,
   `twitter-archive`, `claude-code`, `codex`, `apple-health`).
   Their deployed input is a file or folder the owner uploads or points at, so a synthetic file is the same input the
   deployed entry takes. The host side is played as the deployed host plays it: spawn the connector, one `START` with
   the required binding descriptors, stdin closed after `DONE`, stdout kept byte for byte. This is the Collection
   Profile's published host contract (section 4), not a test door. The connector runs from source at the head named
   above, not from the installed bundle (same code; the bundle adds the dependency loader of the host).
2. **Network and browser connectors, no.** Each one reaches its platform's real address; the deployed setup offers no
   way to point it at a recorded site. The recorded-scenario replayer (`DCX/packages/polyfill-connectors/bin/scenario-verify.ts`)
   is a developer tool, and no scenario file is committed; recording one needs a real account. They are left out, and
   no route is invented for them.
3. **The DataConnect server half (ingest, owner token, screens), not here.** That is DataConnect's product and its own
   kit; contract section 6 is not needed for data-connectors because this repository runs no hosted instance.

From the first run, the kit measures only on two entries: the documents as published (OCI registry, by digest) and
the run protocol above. It seeds no database, mints no token and adds no route.

## 2. Role map

| PDPP Core role | Plays it? | What the product supplies | Code | Throwaway on fixtures? |
| --- | --- | --- | --- | --- |
| `source-declaration` (publisher of declarations) | Yes. Each published connector carries a SourceDeclaration as a signed OCI referrer of its connector manifest. Publisher id `https://github.com/PDP-Connect`. | `source-declaration.json`, read from `ghcr.io/pdp-connect/connector/<key>` by digest. | Built: `DCX/scripts/build-connector-oci-artifact.mjs:467-477`, `DCX/packages/connector-installer-core/source-declaration.mjs:29,98,152`. Published: `DCX/.github/workflows/publish-polyfill-connectors.yml:493-531` (`oras attach`, then `cosign sign`). | Not needed: the published bytes are read as they are, pinned by their OCI digest (a sha256 of the bytes). |
| `declaration-publisher` | Yes (same documents). | Same declarations; 5.5-4 is a statement. | as above | n/a (statement) |
| `collection-runtime` | Yes for the connector side of the run protocol: it emits the RECORD envelopes Core 4.6 binds. The host half (spawn, ingest) is DataConnect's. | The connector's raw stdout for one run. | `DCX/packages/polyfill-connectors/src/connector-runtime.ts:993,1896-1921`. | Yes for file-input connectors (section 1, point 1); no for network and browser connectors. |
| `profile-publisher` | Yes in name: this repository publishes the canonical PDPP Collection Profile (`DCX/docs/spec/collection-profile.md:1-40`). It defines no evidence procedure, no processing permission and no companion binding over Core RS operations, which are what the suite's profile-publisher checks read. | Nothing the suite's checks take. | `DCX/docs/spec/collection-profile.md` | n/a |
| `authorization-server`, `resource-server`, `client` | No. The ingest receiver, the owner token and every read are DataConnect's. | | | |

4.2-2a ("a profile-defined ingest or write interface that receives [a conflict] MUST report the conflict to the
producer") is filed under `collection-runtime` in the suite catalogue, but in this setup the receiving interface is
DataConnect's `POST /v1/ingest/:stream`. It is the other party's record (see MEASURED.md, contract gaps).
