# WHOOP verification

WHOOP 0.1.31 preserves known starts on open cycles and defers unfinished
measurements without advancing their checkpoints. Its six streams now report
source enumeration and accepted identities through the shared coverage contract.
The required conformance checks pass; the fresh [diagnostic replay claim](../claim.json)
binds the corrected source and manifest. Both recorded runs passed three
successive offline replays. Optional mock mutation remains UNKNOWN and semantics
findings remain advisory; replay is diagnostic, not exact response-sequence proof.

[Connector verification](../../../../docs/verification.md) owns shared evidence
boundaries, filing and maintenance. This case owns the WHOOP observations and
reproduction. Raw recordings and session credentials remain private.

## Coverage repair

The original gap was runtime evidence, not a percentage of tested lines: every
stream declared a coverage strategy, but the collector emitted only records and
state. It had no registered conformance driver. A successful sync therefore
could not substantiate its coverage declaration.

The repair measures raw source IDs before transformation, records accepted IDs
through the runtime's `beforeEmit` hook, and deduplicates each stream separately.
Pending or rejected records stay considered but uncovered; their previous cursor
is retained. A newly requested stream without a cursor receives a full backfill.
Coverage is emitted only after successful enumeration, including genuine empty
boundaries. The real collector now runs in the shared coverage oracle; all six
WHOOP unexercised exemptions were removed.

A 200-day response can hit WHOOP's 100-cycle cap. The collector explicitly asks
for 100 and bisects saturated windows under bounded request guards. Live
inspection then showed why whole-cycle deduplication was wrong: split windows
returned 58 + 43 rows for 100 distinct cycles, and each copy contained only the
nested measurements belonging to its own window. Selecting the later cycle copy
lost a recovery and sleep despite a passing replay. The regression now includes
that filtered-overlap shape; independent per-stream identity accounting preserves
the union without double counting. A receipt or self-generated replay oracle
alone would have missed this defect.

The fresh source-identity audit compared distinct raw response IDs with production
collector output, captured counts and receipts. Every stream had zero missing,
extra or duplicate identities:

| Stream | Initial source / emitted / covered | Saved-state refresh source / emitted / covered |
| --- | --- | --- |
| profile | 1 / 1 / 1 | 1 / 1 / 1 |
| body | 1 / 1 / 1 | 1 / 1 / 1 |
| cycles | 100 / 100 / 100 | 6 / 6 / 6 |
| recoveries | 88 / 88 / 88 | 4 / 4 / 4 |
| sleeps | 88 / 88 / 88 | 4 / 4 / 4 |
| workouts | 42 / 42 / 42 | 0 / 0 / 0 |

The first run started empty. The second used all six saved cursors and narrowed
its request window. These observations establish the captured account/range,
not a guarantee about hidden or undocumented provider history. The captured day
ranges were closed; open-cycle and pending-state behavior remain fixture-proven.

## Editable diagrams and Stately views

The JSON files own the diagrams. SVGs and Stately URLs are reproducible views;
opening a URL renders its embedded snapshot without saving to an account. It does
not run the connector, every possible event order, or a formal checker.

[Verification process](https://editor.stately.ai/viz#machine=zVpdb9s4Fv0rF9rHtew0LQZT58njKK3RjJ213c4uBoXBSFcWJxSpISk7RpH_vriklDipnFhOXcxjU5q8PPfr3EN9C3gS9AOtlA06gd0UGPSDhGuMLSZBJ-CSW87EWCU4ooXrTKkiXKHmKY-Z5UqGhVYxGhN0AqkSNEH_z29-02fXFkyjtLSnLIXoBAmzLOh_C25w89JPK5tesKd7jimXCLFgPA86QY7-gARNrHlBS4N-MFOljjFcljzBBKqfQsLZUrMcVAo2Q4hVXgi0mIBQMRPwx8fJ5Aq4XKGxfOlO7UK0QmkNMI2wbQ7kXKCxSqLpwjzjD5tnzIBUFq4RJaRK50yIDeQqQRHGGcY3mHRhWGrCCTSaUtg-CL5C4HmhtIV_g2ErTEJjmUXQmGo0GeTMxhlwmWCBMqHfGndH4PQPbjmaDthMIzpLpDKWx6CxEGxjoGDGdIDJBJgQoPHvkmtMIFbSWShjBGebX9kN7u7uOi-6-6krHnz_vKMfx8QOf-KKLhajizt_VQphFZue2RiLefjYUXnyr1SVOvy7pD8qSQcRgqUJ-oG6NqhXLvIfx8mY5ehiwa9wW3XAakbAWgNqLVE73OJMKePXGnIpGgulwbQUYNHYbnD3dT_QrrRakVuXGo0hKw4FrmGj58GLlZQYW6VNzx3T49LiUnv83CXsfqhdMC64XIbXmCqNlF4qdSCVkqWpqzEUWlYrYWCNmqyMlU4w2R-mKRaMe-jJtINR-n6fnwRSdbALLoqiMyg0urVgrOaxBcy5JahMnGHOTBcuVFwaTKpCRIfd5-PeqJUUpMzcgOFLGfLDw6txq9bYJXjbtab_9u1p-Pb9r3sBN6RC5GsgGB_akHJtbBdGKXALnAosCCWXqKE07Fpgp8rUylJaUhe5_cGbbG9xMG5Pd_kZkPkz635mqgCqbDgDiSvUUJQWYo2uXTBhgEsXnD41uVwCl8bqMnbVc3_UhqywpUawa-XbmC6lORi9Xbs9j-Lg8_zjZDoaf6A2YCwWe9Yxiio6AYxl2hrAvLCbMzAYK6pmBg2BWqcp9eMuTNEyLsHEKJnmqgMfB1NXXoxVmi3Rr_OUQmxaFTzBNqDd9lRAPRKvKXw79msZkfWynmvR3b-MazUvo_ubstnD8Wum87BOZ3Kqq2yYeCbmbUtAaRYL7MKQjoKKVXku04E1txkInnPLWsboVV15yU_Vlocju2u3o1AXLlPUuinnK9xhrfRNKtS6X_GWlHFRauxAyoTh6QayTaFshoYYYqyRopNBWvWaB_4A64wLrLsUFYTKLS1qgVbGeJbrSVNFAg4vB7s3fB7tLlsSb--ZGy6E6ZXGn7cJaf_wIcZDlaaCS-zNPo0uL7t50j99H7473csDc-KCG2kzJKpdmXZPuV20EocstCITNRWIosDEXUTjXxjTXAGW5QVq5wkqxGcuIbZ5viuDGafysnE1nmluVNXjquyqarmfYx7NKabMc6apDnWOwXJGW4Zqtn4ylGzAIJXV20JRrCVlIcgunzkpF5YuHqoVasEKEMpQxbUZs8DAoEjDJUrUzDp0XDnzBQJYHGNh2zT3aMVESUdvzTwHh-WOzY7SpAYEioF6z47nhR2ICTbqN47aEsu0Geqt2c7Pc1uR1KYbDevdaZSlCMbDGVHzXrESStPFNZPL17Sl05PTX8I3p-HJ29AHSW8aDc5_jwjmGiT6H8b1XoDPXf45LeIB5CUrKNtKLauW5YixVdv10-c1ndOFQR2w1OWACSVpLk8cBGgsuxbcZHW21MRNYjuu3zDF-6b6CtLw3J6VjpRyycQ_yGH3RudM8hSNrXKk6hiVB-kWZ6Dcj5jY5hGgMSdKh7dUnrjtwlhBjnqJoIg2X4u6mHJDIo3gVeF5COKlRpTB3d3XToDJcj-17JF8Eg4vB6PfF-fRxWgcnYcndHGHZEs5zDK9xJfc3qRB1HGApHfNvaMf2fRDJuf-m7fvwtNf3u831RQowVUH0wGqYcRJcmSm1Jh7VU5S61sxwROg4DSQeDi8vCeJEL1Cmgmn0fliMD5fDCfj-XRyubiaTr5E4xbeaQB6Pw99L1s0OajZvpc70YdoPJ_5dJNW8-vScrncrxtBym9BIibEXbaKn-vaRD0981GlBd4C-if3DYcfo-Gn2eJqMJu1SofvcdsX7wa1ozEntg07Vs__Tau1cRN9nVLASpsRp3L0yWZalcvMsUdzE5L2kcC1_9FrxKJwFs1mo8l48WVwOWoHewN8-yG_a-JvAv-ReccCvzaIedWpluV9d_divEGkd4XrjSP4lVTl5IHXgE_2LqbRfz6Ppi1j_mDwn4pVTaA_MusnCVrRLTfWjaD1dnV4h5QIUDCbncGbK2bMWumEGjNNDAWjYUFsgBWOZybgxkDIUBRtMuMRLOFs9GEcnS9GbQr_U2CPkAu1VUfLAyUtlyXWw6ULsEKrlFQCo7bEQ9SgrmkSNf59xLeEV0qI4XBwNf88jRbDye9Xl9E8aoH-Lhz37r07lLPGhvDEzGO5o7KKLQln64Gm1yu_by_BWDBPts4qlaB62fKS2g9yxsVgdNmqOL3OFbuktucc4U3cmjC9dvNzHxY_IRaODmFyP7q7S5BEY7F-FqISl7JStGNKTdEZTqOry8H_DmJMO6J9z5q1W6JrpqxbZh4rVxz61QBedwVItcqBuSAM7zU5pR9N336O-mHOaJ0tr3VGm3x5ZGPLdClYfMOWaHqFEpuUC7ElqfauuezVzyOV7OpHv1_fh2_enew3_M15jjREKA0Z0-4bDqtiJWp5G1Am5pHU2fHiSp1smlxqW_WhRvTC8-noSzRdXIz-e8j81-yPYzSi7-x8nReNju-92KvJV8Z0pdmE9bhxP9m_C09PTlq0slBJsYE4cwM-xEzSRfXmobNV172fJ91S91BJX2a0bGvNvh1OxuNoOJ9MF7PJ5-kwWgw_DsYfWqXsq128x5y_y8xj1c9ZpUtWvqk0ZZqI3PhTO4asvlYlFf12ZXNXzwgrIeOAwf-ZNrSfJ3Zo-jvcsW3l0RhfKSEthdi26Aw-jz-NJ3-MvxP6ie9RAWQtPxlpundYj3uL4eRLNB18iBbVsS08sgPQPVlF45tBcxvbYWo7t2hccVyHTIZYzZ4PxTCkChRymaHmFpNwyfZ9u5FQSm_9g79cxjC9qd4TDL0iVHWDm0pmqGW1s_vvXWzNU1p1tEbnDi4vFw-oPehZP8u3zz8yNEoQOyw-2uh7_3nmLksNsNTShO8_NL1_72RxrErppAvyZPVcibcYl-0815AA4X2ET6MP00oKG51H4_noYtSuWDZm1499O3jW1n_Q69G81LJ6L6hAqRkml1ZRz_NfO0KshPBS1JbsXX0C6c_z3KTy8ddOwKRU1RtT0P_zaye4XWpWZDP3vd8X1MZb8KZ70j3Z_e30XScQbKNK6_9-938&encoding=deflate&format=xgraph&panels=none&session=%7B%22view%22%3A%22standalone%22%2C%22mode%22%3A%22view%22%7D)

[Offline replay](https://editor.stately.ai/viz#machine=zVtdcxo7Ev0rXfOyL4xt_JXYfiKYVKhywBdwdlO3UpTQNIzWGmlW0uCwKf_3rdYMYGwD8gfZPNqe0bT6qLtPn5Z_RSKJziOjtYtqkZvlGJ1HiTDIHSZRLRJKOMFkRyfYpgfvUq3zeGT0nUUTG8wlm0W1SOkEbXT-969yuTVP5cygcrSOKqSsRQlzLDr_Fd3ibP1LlQVrv773jUmRMIfAWe4Kg1EtyrBcOEHLjcid0Co6jxoj6wzj9BPoMbgUwWDOhMEEqjXhS6MHiRFTNMBUAlM0YizQ7EEP_1OgdRYyNgNTKOBa8cLQhuQMhPLLiSyXmKFyjD5yAS4VFiaG5Sngz1wyoSxoRZ_1iwFzwMCJDPegrwvDEdA6kdFmcllYYNIgS2agRxbNFBNwZMIFKE0vjrXJmASuDcGl0FrIjdbjvej-_r62AYrnXLbEZh0Qq2ht8DpORYKKoz8P1u8rOo9yxm_ZBO1-ruVsLKSMuVYKudPG7lvD9y1HxYzQ-_Mvp2xhsLPnp0cf4g9H9agWWcdcYaPzaO4WMm4FaQJLGAQGhWUjiR5WwrMyNgHrtGETBFoL96L7H9tcdsUKxVMYG7QpCKslc5jQIXD4073Cf9vW260z64dnp3H9qH4a5M7P3sjc6LGQWAN6SnCEO21u0VgYSc1vMQnxYlNqi4BZ7mbkeuOKHBwbvcJ_61faseeODutx_ejwOMhzXSVnPjOUOJfLzD35D3IdU7cP7bfADAKnzQU5tId0kvHBwUZr6dsv9-iGpXbt0voHculJkEs7GqaskA6k1rdFDtpAxlTBJEg9EQo054WxkBRGqEnl8RBPtpV1TErQ47EUlKN14WgFnzbohL_CpSFr7vy4UqAfHwb59lNVBc282JHBCC41upiklEUvgKgANK7bVUFslhkLUmZBOAv6TsHIiGSCe5Ax3u1XyY2KrsHMl8DcaI7WxlJzJoNOeVlvy32_5mg_ev8NPh8JtfB57OlB6efjs3pcP6mH1adu-QdyhNNcS9CFywu3BzfKFnmuDdUCfaeIhXi-YmHMhKTns9zJoPPcR4ncLaPZoM21sq-p9RuW2vHprX88iuuHR2GZ4UYtLBzpZAbClkRJzctEwenYjQu52MEeNDVxNofApEOjmBNTtJAVlo70FH3ytixbcjbapxMuCIOOZ2jiv5RUeYoJpMgSNPYVGGxYatdU4aQe1w9PPgZhcG2wOtpaCj6DKZMF2ouKaIPCO0qE8Vgy51Att0FPZHqKkCDXCSaxR9AZpiyFw_yxEKc3RvRCodiUCenZXwXdK7y-aa1du_3IH_0VniHUGI15xu2DdHlAKVPYOYWAtuL-xDIJORFeZ9h4LDgoxMSHh08sXEsKcd-0ML-S74rIGTBGR0SVCVkYhERjEAoUV57K6EI5W6P6kKL1lc9z7tdQvu1Lvhcmy8R-WD8-iQ_rHz8EHf9mivyWzrBkZZdhkGVg0dUeZk-uTUX1lfPmj4WiRo5ezrVQLsjDl4JNlLZOcMiZtXAnXApSZMK9Jr9sXq0SBrydUS3iWmpDfjBMTbb7_YGXvS3788f2uWQi2_u31er8NK6HpfmqeCbnMNIupV7cepOpPU4N4jzPiylW9M9ewOEx2GJknXBFWU8TYcsQuQD8ybhblATQJqm6_24_ljhF-YDCUMSgdWwkhU3DKPpnJiR95hYxr8AXavIKiNYutAadMlHsgOscnR3G9eODs6DU1EPHKnlEGzHxJ31hPGkYkJRHT1hSWSgmyNHC-ldINhFcOHDM3oJQ1pnC56navLazwumM0bmlngq4RKaKHEaYsqnQpkLoRy3CZLJNo3oijMStb-3LVqfZGt70G5-uWvEB7dk770WClGNmguuh3qouzA8CTlG5QQn3I9P-MM2gg6Sh6RxL6CVFo2e01PVWbUbVB4cE0Xpg2p1vjav25a6QWRt0GyGpjNq9KHZ6ECyKfRXWUsjNLaEQY6BYhsm8ur9ZCIub3c6g9a_BsNdqXH4PwmTb0d8G0Hoh6DmEVuz7w8SixlSLZC5LG50UHBPI0VhhPVOodhc7NiqbgJiSnQGvMbxBfYv7g0ZvcHM9HDQ-DZtX3X4rLJrWe34bZhukpudAe2rf70AujI082QrX-lZUtLQseAuxeYRj_-iCbL9F4Yv7rX6_3e0Me63-oNsLxGyD57eBFiJmPYveIzv_MM1r3uJlzPm-mkYFVZNU84SD9rwgh5OCmcSuzhL85t9FYox7reurxvcXZM8QULZG4yN17DkQHxq2I1L5sf6EVG6QGSrhbBlLfstCkV42FW4Gd4RnoideUPe_DSpvK86IvwwG18Ne66-bVn8QFl-PfLnN9xuktedgeGjPH6a-fSV_l7OOwkfMqlxWnshUU8lgT_f7cmguu50wOv5SSAJkhuegIXv-AAWivxQ5K5kdeClx-hiRNH4mDWe1k33BnGQVhUa_3-4PGp3mbrB4Efte2hLVIp-o6YmqOfa9R8NnirbtaNfRCqP7HY0CPsT1k4MwvAZ0RYBaU0_60KJyFpY7qbQ4Sul-B8P5_QWXogGXMpIk1CvC5wFw9R0AF1JTVvDaHQ5hwnVb-esU9BOTwCyRbkZdkhfCHvr-XK3EkFncNUiLjJVliLoXoYowpXQVl3an0Ry0v7WGg_bXVvdmN1XnRWH12KKdakphnO2f89p-K6QshaKq8iPwVMjEo2CQRgckDhq6QbRofF8OSrN7ddVqDojFfm60r0K59i5ReWLSewp_ayvRQT0-rAdmtmZJzbRZzA44UxQxI-Q6Qz9nKK9DMBsUKOu4Utzsfr2-ag1aw0_dy-_Dz92bThhAG8jXNqw2jOOeR-uJhb9jgnQSPrhrEtsBpmYrOjlwVpCwPppBsZiulrO5ciWfMN-GXqdbKZjUIV53O_0wKvEG8DZN9Z5D76mF_5_x3_oLWjTD85cNFTq6lrWg34YtiYJQtKdlL1tNoN4yyI7nDhl-vrn63L4KTY0bwud9utXHVv2OMXlYoPXQFaYUxVevKzjtf1ktf7EgEQ9uiSxD7k2DcFJpO63moNsbkh7a7ty0-kGwbQqc98DtGbt2DtzxWXwaFmXNOSCabvWJ8gbx4mNU3ZaYsbHzYYfARuV1nspTbwXuNUTkLbD9VlLyZFAsVII_PfU4PosPP7zo9m9CgUOfWRAQf_MsZxP24E5biWHFVN7jYkPc7TWaV63h18ag-SVUSd8uOWzDafP8_jmwVu18xzjzQ33rx1NnB_HpWdjA8LIayM_lCowXhWplcr8Hy1uKnj5WrBKZIbqitBKcyH411A-VNYJhbfe9x34Xri-Kv0c27qgJOD0Il6Mafs_73gH7fs-QCeu19nL-SKFJ6sYUTSK4W47rPaolvYzO__5Ri376f6To8xQz9o2mYv4D9b2DvYP1_1tyX4skm-nClb-__x8&encoding=deflate&format=xgraph&panels=none&session=%7B%22view%22%3A%22standalone%22%2C%22mode%22%3A%22view%22%7D)

- [Verification model](verification.xgraph.json) and [SVG](verification.svg)
- [Replay model](replay.xgraph.json) and [SVG](replay.svg)
- [Inspected-source hashes](source-snapshot.json)

![Verification process](verification.svg)

![Repaired offline replay](replay.svg)

These are explanatory XGraph statecharts. They abstract verification milestones
and one browser request at a time. Named conditions are source descriptions,
not executable implementations. No TLA+, TLC or Everystate result was produced.
Formal verification, when used, follows the [repository checker policy](../../../../docs/system-investigation.md#formal-model-checks).

## Recreate the diagrams

From the repository root, with its pinned Node version:

```sh
node connectors/whoop/evidence/2026-12-03-replay/view-links.mjs
```

After changing a model, pass its parsed JSON to Stately MCP `export_machine_image`
with `{ format: "xgraph", machine: model, imageFormat: "svg" }`. Inspect the
render, refresh its source references/hashes and regenerate the URL. Reuse the
emitted URLs in this document and the PR. No hosted account model is required.

## Reproduce the verification loop

Start with [TESTING.md](../../../../TESTING.md). Run one suite at a time.
The final repair passed 37 WHOOP tests, including a Toronto-time run, and all 40
shared coverage-oracle tests. The original replay repair also has 141 owner
regressions; its code is unchanged by the coverage repair.

From the repository root:

```sh
scripts/test-sandbox/test-sandbox -- node --import tsx --test connectors/whoop/integration.test.ts connectors/whoop/pilot-fixture.test.ts
scripts/test-sandbox/test-sandbox -- node --import tsx --test connectors/_conformance/coverage-conformance.test.ts
```

From `packages/polyfill-connectors`:

```sh
../../scripts/test-sandbox/test-sandbox -- node --import tsx --test src/scenario/browser-har-replay-browser.test.ts src/scenario/browser-har-replay.test.ts bin/scenario-verify-strict.test.ts
npm run verify
```

| Reproduced failure | Regression owner | Required result |
| --- | --- | --- |
| Open intervals lose their known start; pending measurements fail validation | [WHOOP integration tests](../../integration.test.ts) | Preserve known starts, defer unfinished measurements and complete them on refresh |
| Receipts absent, rejected/pending rows incorrectly covered, new stream backfill skipped | [WHOOP integration tests](../../integration.test.ts) | Measure source/accepted identities, prove empty and selected boundaries, retain incomplete cursors |
| Capped windows lose cycles; overlapping copies double count or lose nested measurements | [WHOOP integration tests](../../integration.test.ts) | Read cycle 101 and retain window-filtered measurements exactly once |
| A later history window fails | [WHOOP integration tests](../../integration.test.ts) | No aggregate coverage/checkpoint declaring the failed boundary complete |
| Coverage declaration not exercised | [Coverage drivers](../../../_conformance/coverage-conformance-drivers.ts) and [oracle](../../../_conformance/coverage-conformance.test.ts) | Execute the real collector and prove all six required stream strategies |
| Startup tab or cached newline-flattened headers stall replay | [Real-browser tests](../../../../packages/polyfill-connectors/src/scenario/browser-har-replay-browser.test.ts) | Restore the captured session promptly; fulfill preserved policy values legally |
| Uncaptured response body reads as an empty success | [HAR replay](../../../../packages/polyfill-connectors/src/scenario/browser-har-replay.ts) | Use complete captures only for the same request, disclose substitutions, abort missing-only requests |
| Required owner assistance is followed by a false PASS | [Strict verifier tests](../../../../packages/polyfill-connectors/bin/scenario-verify-strict.test.ts) | Fail on required owner action even with progress and DONE; ordinary control still passes |

For the account-free two-run CLI and tamper control, follow the existing
[offline verification skill](../../../../.agents/skills/us-verify-data-connectors-offline/SKILL.md).
Require two recorded/replayed runs, the provider stopped during replay, and
tamper rejection at `record_hash`. This proves tooling, not live WHOOP behavior.

## Account recording and replay

Use only the account owner's authorized session. The task log identifies the
retained browser profile and approved private output location. Name the capture
location before running: HAR, storage state and browser profiles contain session
credentials. A saved-login lookup does not authorize plaintext env-file storage.
Follow [Agent access](../../../../docs/agent-access.md) and the user's credential policy.

Use [AUTHORING.md steps 5–7](../../../../AUTHORING.md#steps), adding `--record-har`.
Keep failed captures unchanged. Collection source/manifest changes need a fresh
recording; a replay-driver repair may retry the original. Inspect source IDs and
receipt counts independently of the producer's replay oracle, including split
and overlapping windows. Replay the final recording three times without
normalizers or comparison exclusions:

```sh
node --import tsx packages/polyfill-connectors/bin/scenario-verify.ts whoop /private/path/scenario.json --require-capture-source --json connectors/whoop/evidence/claim.json
```

The final capture at source code revision `f937e8c0` passed all three attempts,
both runs and six declared streams. The claim discloses 24 requests served from
complete same-request captures after skipping uncaptured-body observations.
Exact response sequencing and OS-level network isolation are not established
on the authoring Mac. No Community UI or release behavior was verified.

Finally run full conformance on the clean final PR head:

```sh
npm --silent run conformance -- whoop --json
```

Require exit 0 and `review_ready: true`, with manifest, tests and coverage PASS.
The PR carries the final-head report. The earlier required coverage UNKNOWN is
closed by source accounting and real oracle execution, not an exception or
weakened checker. Optional semantics/mutation findings remain disclosed.

## Repository evidence snapshot

At PR head `2558e7d` on 2026-12-03, the existing evidence evaluator found 69
connector manifests (38 require a browser): 64 had no committed replay claim,
three had bound diagnostic claims (Claude Code, Codex, WHOOP), and two had stale
diagnostic claims (Readwise, Strava). This inventory says what is committed and
bound at that revision, not which connectors work or how a teammate tested them.
Recheck current claims with the existing summary command, for example:

```sh
node --import tsx packages/polyfill-connectors/scripts/connector-evidence-summary.ts whoop readwise strava
```
