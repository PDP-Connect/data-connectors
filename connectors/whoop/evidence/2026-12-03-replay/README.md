# WHOOP verification

The WHOOP 0.1.31 repair has failing-before/passing-after regressions and a bound
[diagnostic replay claim](../claim.json).
Both live import/refresh runs replayed successfully across all six streams.
**Full conformance remains non-passing:** required coverage reporting is
`UNKNOWN`; optional mock mutation is also `UNKNOWN`. See the full report when
reviewing the PR. This document does not authorize merging or publishing.

## Location and maintenance

This dated case sits beside WHOOP's latest machine-readable claim in
`evidence/`. That directory is already excluded from the collector's source
digest: editing an explanation must not invalidate a recording of unchanged
collection code. Keep raw captures elsewhere. The [shared verification guide](../../../../docs/verification/README.md)
owns the filing convention and explains how this fits the other test lanes.

When collection behavior or the replay driver changes, rerun the affected
regression and its ordinary/no-fault control. Update the diagram only if its
states, transitions or cited evidence changed; regenerate its SVG, Stately link
and inspected-source hashes together. A diagram needs no periodic account save.
Source/manifest changes require fresh account capture before renewing the claim;
a replay-driver-only repair can retry the unchanged recording. Keep an older
case as history and open a new dated case for a separate investigation.

The shared HAR changes are injected only by the recorded-browser branch of
`scenario-verify`; live browser collection does not install that replay preload.
They close only the fresh replay context's startup pages, repair fulfillment
headers and handle missing captured bodies. Required owner assistance now fails
in the replay CLI for every driver. WHOOP's parser and navigation retries remain
connector-local. This is shared replay-tool behavior, so other browser connectors
can be affected when replayed; it does not establish their live compatibility.

All five [CI workflows at runtime head 2558e7d](https://github.com/PDP-Connect/data-connectors/pull/739/checks)
passed, including six polyfill test shards, PageShim, macOS browser safety,
artifact and contract checks. The [focused regressions](#collector-and-replay-regressions)
retain ordinary-response and no-assistance controls. The later case relocation
changes documentation only and preserves the source/declaration binding. These
checks do not repair WHOOP's inherited full-conformance coverage gap.

## Editable diagrams and Stately views

The JSON files are the diagram sources. The SVGs are rendered views; the links
carry a snapshot of the diagram in their URL fragment. A saved Stately account
model is not required. Opening a link renders the diagram; it does not run the
connector, replay an account recording, simulate every event order or invoke a
formal checker. Regenerate links after editing a model so they match the files.

[Verification process](https://editor.stately.ai/viz#machine=vVpdc9pKEv0rXXpdhA12Ugl-4mKcUPEFLzi5u3UrRY2lFprr0Yx2ZgShUv7vWz0jGbDBkXCSV0r0tM7pr9Oa7wGPg16glbJBK7DrHINeEHONkcU4aAVccsuZGKsYR_TgKlUqD5eoecIjZrmSYa5VhMYErUCqGE3Q-_u7N_risznTKC3ZlIUQrSBmlgW978E9rn_019KnH_jTvsSES4RIMJ4FrSBDf0CMJtI8p0eDXjBThY4wXBQ8xhjKv0LM2UKzDFQCNkWIVJYLtBiDUBET8NfHyeQGuFyisXzhTm3DcInSGmAaYdsdyLhAY5VE04bblG-Mp8yAVBbuECUkSmdMiDVkKkYRRilG9xi3YVBowgk0mkLYHgi-ROBZrrSFf4HGRKNJgcnYmZXKWB6BxlywNeTMmAvQ-L-Ca4whUkvUbIGgMWNcGvg8_jSe_DVuBw8PD60fcvYUzw2BL7O1S-wBUnDJY5QRuuAxjhOKQxWZE7M2FrNwF-0s7p2FnbdBKzCW2cIEvUDdGdRLF7S7FI9Zho5G_4Qz0AKrWYTArQG1kqgdhFGqlPHPGmIDjYXCYFIIsGhsO3j4Wg-qG62WhPNCozHkxbFw7TH0MmSRkhIjq7Q5cceccGlxoT1q7iWs6XXOzsPu2_e10LtiXHC5CO8wURopQ1TiwCokSxJXJiBS0molDKxQk7eR0jHG9eGaYs64p4BcPBqt53Z-M1ilAy7YKKouINfongVjNY8sYMYtQWaiFDNm2nClosJgXNYUOtS4xG2CXkFBy8w9GL6QIT8-3PaaaoxhjN8IuLPuWXj27l0t4AZU78CwJUHjQx0Sro1twygBboFTrQSh5AI1FIbdCWyVmVt6So9Uta4-eJNtE0fj9tTK0ZC96dSGzJ9ZtSZTBlDpwwVIXKKGvLAQaYxRUsc0wKULTp-iXC6AS2N1EZHNBiE3YLktNIJdKd-RdCHN0egdsvYyiv3Ptx8n09H4AzWDTudd2OnWA-6K4orOAGOZtgYwy-36AgxGiuqaQUOwVolqmcU2TNEyLsFEKJnmqgUf-1NXaIxVrqm65_x8INaNSh-1au3MUyn1WLymBB6w1zAmq8dOXKtu_2OU7HXC7ptaEP-hbLrxYcV0FlZZTdy6Aoexn628gzEozSKBbRjQeVDOSX6gacGK2xQEz7hlDUP1pirAWzPS8fAesvaKOabTfTLIcJmg1vsyvoQbVkrfJ0KteuUUkzAuCo0tSJgwPFlDus6VTdGgaVH6U2QySMpOs5kmYJVygVWPonJQstGgEmhljB9X_QhVjgLHF4PDBl8Guc0WNICfmHsuhDkpjD9vHZL9cBPfoUoSwSWezD6Nrq-Jge778Lxbi4FbmgzX0qZIY3bpWjluGx-kNFHmWpGLmopDnmPsXkTjPxiRQADLshy1Y4LK8IXLA-oBOUqq1L4IppxKy9pVeKa5UWWHK5OqrORekOwIDlNkGdMNatBwyURBMRIp6XQIYXssfweMNanlbzph5229Wt43VFegstryA1Rro3XcLEjjmE1Rb2khii-zDXqTon3tQPejsJtZLjYHZtwYLhdH41fPdinUEy6ZCFpBpITShJNmcvGTiv3bsPOmVlJc7hWeJHevCiG24wBihU7zUj8tJxBTylHINV8yi_S6MVKoF_KxC7dhsGXFu0SJgQYSrbJypikzw6eERtLITRrxo0zenOT71Cua8Us2n3DYKEPePc2Qg-z0hXgW9uQCVfuVKkQMOeqMW2oQhRDhtqt-6XBBk7dGgcwgKJop70RVa7ihZYTgjyP311aA8aLeFmhnoxAOrvujP-eXw6vReHgZntLLuZdvuOaxTC_wR0ztE-gVdUh7nFvPzY5Pv19OTnKU4FLatIDqFJGWITOFxsxvmyR1giUTPAaKJwOxh8OvrSTNB6_YW4TT4eW8P76cDybj2-nken4znXwZjhuwswfoegw91_L7CNrv34-z6cNwfDtzvf-sXp-BhH8DiRhTA9-aoGzKrJu_fPtXhQXeqOrsvGU4-DgcfJrNb_qzWaMkeI5WXZT3CP69mbDtWFNtdhp2au7q_tBqZZysrVIJWGFTkq8RDRU21apYpG6IMvchLQBiuPN_es3GJJwNZ7PRZDz_0r8eNQN-D4D1sD8ke_fBv-Per5PGlUvML1-qRbMfX_2q2SDSpvxu7SbdcmPjNPJr4CeP59Phvz-Ppg3j_mj4n-5s9sG-49Zv2usMv3FjnRarzFUBHlIqQM5segGdG2bMSumYWjADgznTzKJYA8tJfpDoID0EKYq8SW7swBLORh_Gw8v5qEnJfwrsL8iGyqtfmAlKWi4LrHSWC7Fcq4QEs1FbWzTUoO6s-6DiPhz4xvDKXVo46N_cfp4O54PJnzfXw9thA_wPIVm77x5YIO1tC0_cbEhI933YOT-tu1onv9iCkLYeavqw4y2fxBgJ5keti1Iylx99_FrpJ9Fx1R9dNypQryPj0LrpJSq8i1ui0KuCn7mhOkjSJ8TcTUMYP2py5ztpMovVhxGqbgkrRLNBaV9YhtPhzXX_v0cNTAfCvGa5Orym2j-nbrl5TJLU27s6_EsRXrUEr5CZi77wcTOlNp8OJG1QvPD_WXQ0TpPX0tEkUXZ8bJgnOYvu2QLNSa7EOuFeL1dN_47Lk-oDQbl89IrvnStz9TTfLc-QVITSkDLtriRYFSlRLXkBZWx2Fn4td4vgMd00UWobtaC96IWX09GX4XR-NfrPMbJvPx-_ogc98_N1LBodPbJ4Uk1eKdOhz6uwUhuPgv487J426WGhkmINUep0PURM0ovq9aalla_7KCjdo-5jHd1WaNjP9nM7mIzHw8HtZDqfTT5PB8P54GN__KFRyr6a4hry_pCbDSvo-VnYOa-Xfv4-0CM75eaMBJFTPxU15PedKqjwNyuch_pGWG4wjtD-L7SielwcWNkfIGTby1-32J8W0u0jt326qG4sPVto0rBHRZA1vDqx783DSu_NB5Mvw2n_w3BeHtuAkwOQ1uOj3ieA_a3tgOvNiOp2T8PueaeeUCovqFUPgCosbeYfb5lpXHJczTWyeN2jD5QNitdefvrX1_PNi272Ur-Lnpe3-nvXCAc8Pmbrf16LlUsVFbQhpjWAsKgls3yJFy5J3BBekuQuOPLq8ogu5GaNz6RU5df2oPf311bwbaFZns7cxaUvqI0_qdM-bZ8evs_50AoEW6vC-t8f_g8&encoding=deflate&format=xgraph&panels=none&session=%7B%22view%22%3A%22standalone%22%2C%22mode%22%3A%22view%22%7D)

[Offline replay](https://editor.stately.ai/viz#machine=zVtbcxo9Ev0rXfOyL4xtfEtsPxFMKlQ54A9wdlNfpSihaRitNdKspMFhU_7vW60ZwNgG5AvZPNqe0bT69OXotPwrEkl0HhmtXVSL3CzH6DxKhEHuMIlqkVDCCSY7OsE2PXiXap3HI6PvLJrYYC7ZLKpFSidoo_O_f5XLrXkqZwaVo3VUIWUtSphj0fmv6BZn61-qLFj79b1vTIqEOQTOclcYjGpRhuXCCVpuRO6EVtF51BhZZxinn0CPwaUIBnMmDCZQrQlfGj1IjJiiAaYSmKIRY4FmD3r4nwKts5CxGZhCAdeKF4Y2JGcglF9OZLnEDJVj9JELcKmwMDEsTwF_5pIJZUEr-qxfDJgDBk5kuAd9XRiOgNaJjDaTy8ICkwZZMgM9smimmIAjEy5AaXpxrE3GJHBtCC6F1kJutB7vRff397UNUDznsiU264BYRWuD13EqElQcfTxYv6_oPMoZv2UTtPu5lrOxkDLmWinkThu7bw3ftxwVM0Lvz7-csoXBzp6fHn2IPxzVo1pkHXOFjc6juVvIuBWkCSxhEBgUlo0kelgJz8rYBKzThk0QaC3ci-5_bHPZFSsUT2Fs0KYgrJbMYUJB4PCne4X_tq23W2fWD89O4_pR_TTInZ-9kbnRYyGxBvSU4Ah32tyisTCSmt9iEuLFptQWAbPczcj1xhU5ODZ6hf_Wr7Rjzx0d1uP60eFxkOe6Ss58ZShxLpeZe_If5Dqmbh_ab4EZBE6bC3JoDymS8UFgo7X07Zd7dMNSu3Zp_QO59CTIpR0NU1ZIB1Lr2yIHbSBjqmASpJ4IBZrzwlhICiPUpPJ4iCfbyjomJejxWAqq0bpwtIIvGxThr3BpyJo7D1dK9OPDIN9-qrqgmTc7MhjBpUYXk5Sq6AUQFYDGdbtqiM2yYkHKLAhnQd8pGBmRTHAPMsa7_aq4UdM1mPkWmBvN0dpYas5kUJSX_bbc92tC-9H7b_D5SKiFz2NPD0o_H5_V4_pJPaw_dcs_kCOc5lqCLlxeuD24UbbIc22oF-g7RSzE8xULYyYkPZ_lTgbFcx8lcrfMZoM218q-ptdvWGrH0Vv_eBTXD4_CKsONWlg40skMhC2Jkpq3iYJT2I0LudjBHjQ1cTaHwKRDo5gTU7SQFZZCeoq-eFuWLTkb7dMJF4RBxzM08V8qqjzFBFJkCRr7Cgw2LLVrqnBSj-uHJx-DMLg2WIW2loLPYMpkgfaiItqg8I4KYTyWzDlUy23QE5meIiTIdYJJ7BF0hilL6TB_LMTpjRG9UCg2ZUJ69ldB9wqvb1pr124_8qG_wjOEGqMxz7h9kC4DlCqFnVMIaCvuI5ZJyInwOsPGY8FBISY-PXxh4VpSivtDC_Mr-VMROQPG6IioMiELg5BoDEKB8spTGV0oZ2vUH1K0vvN5zv0ayrd9yffCZFnYD-vHJ_Fh_eOHoPBvpshvKYYlK08ZBlkGFl3tYfXk2lRUXzlv_lgoOsjRy7kWygV5-FKwidLWCQ45sxbuhEtBiky419SXzatVwoC3M6pFXEttyA-Gqcl2vz_wsrdlf_7YPpdMZHv_tlqdn8b1sDJfNc_kHEbapXQWt95kTC7g8ABsMbJOuKJsm4mwZSZcAP5k3C0qP2iTVIf8bj-WOEX5gKlQYqB1bCSFTcOY-GcmJH3mFjGvMBZq8gok1i60BoSyHuyA0hydHcb144OzoArUQ8cqFUQbMfEBvTCepApIyggTlsQUCn1ytLD-FVJHBBcOHLO3IJR1pvDlqDZv4axwOmMUnnR0Ai6RqSKHEaZsKrSpEPpRizCZbJOinugfcetb-7LVabaGN_3Gp6tWfEB79s57ke7kmJngeqi3igjzQMApKjco4X5k2h8mDXSQpDKdYwm9FFMsiSsdbqvTRHXcDUmi9cC0O98aV-3LXSGzNuk2QlIZtXvt6_QgWPv6KqyllJtbQinGQLEMk3kTf7PeFTe7nUHrX4Nhr9W4_B6EybbQ3wbQer3nOYRW7PvDNKHGVItkrj4bnRQcE8jRWGE9Iah2Fzs2Krl-TMXOgJcS3iCyxf1Boze4uR4OGp-GzatuvxWWTes9vw2zDYrSc6A9te93IBdGOp5shWt9Kyr2WTa8haY8wrF_dMGp3yLkxf1Wv9_udoa9Vn_Q7QVitsHz20AL0ayeRe-RnX-YtDU_yWXM-eMzTQSqs1DNEw7a84IcTgpmErs6MvCbfxclMe61rq8a319QPUNA2ZqNj0Sw50B8aNiOSOXH-hNSuUFNqPSxZS75LQtFsthUuBncEZ6Jnnjd3P82qL2tOCP-MhhcD3utv25a_UFYfj3y5Tbfb1DQnoPhoT1_mMj2lfxdjjQKnzGrqlgZkammlsGe7vfl0Fx2O2F0_KWQBKgJz0FD9vwBQkN_qWVWajrwUsn0OSJpykxSzepJ9gXjkFUUGv1-uz9odJq7weJF7HtpS1SLfKGmJ6rDsT97NHylaNuOdh2tMLrfkeL_Ia6fHIThNaCbAHQ09aQPLSpnYbmTSnKjku53MJxfU3ApGnApI0lCvSJ9HgBX3wFwIT1lBa_d4RCmT7eVvzVBPzEJzBLpZnRK8nrXQ9-fq5UcMosrBWmRsbIN0elFqCJMEF3Fpd1pNAftb63hoP211b3ZTdd5UVo9tminmlIYZ_vnvLffCilLoajq_Ag8FTLxKBikCQFpgIYuCi0Ovi8Hpdm9umo1B8RiPzfaV6Fce5eoPDHpPYW_tZ3ooB4f1gMrW7OkZtosRgScKcqYEXKdoR8nlLcemA1KlHVcKW52v15ftQat4afu5ffh5-5NJwygDeRrG1Ybpm7Po_XEwt8xKDoJn881ie0AU7MVnRw4KyyNTWdQLIao5QiuXMkXzLeh1-lWCiadEK-7nX4YlXgDeJuGd8-h99TC_8-Ub_09LBrV-TuFCh3dvlrQb8OWREEo2tPyLFsNmt4yr47nDhl-vrn63L4KLY0b0ud9TquPrfod0_CwROuhK0wpiq_eSnDa_7Ja_mJBIh5cBlmm3Jvm3aTSdlrNQbc3JD203blp9YNg25Q474HbM3btHLjjs_g0LMuac0A0Xd4T5UXhxceouy0xY2Pn0w6BjcpbO5Wn3grca4jIW2D7raTkyTxYqAR_eupxfBYffnjRJd-EEoc-syAg_oJZzibswdW1EsOKqbzH_YW422s0r1rDr41B80uokr5dctiG0-Yx_XNgrdr5jnnmZ_fWj6fODuLTs7CB4WU1kJ_LFRgvGtXK5H4PlpcRPX2sWCUyQ3RFaSU4kf1qqB8qawTD2u57j_0uXF-Uf49s3NEh4PQgXI5q-D3vewfs-z1DJqzX2sv5I6UmqRtTNIngbjmu96iW9DI6__tHLfrp_1-iz1PM2DeaivkP1PcO9g7W_wvJfS2SbKYLV_7-_n8&encoding=deflate&format=xgraph&panels=none&session=%7B%22view%22%3A%22standalone%22%2C%22mode%22%3A%22view%22%7D)

- [Verification model](verification.xgraph.json) and [SVG](verification.svg)
- [Replay model](replay.xgraph.json) and [SVG](replay.svg)
- [Inspected source hashes](source-snapshot.json)

![Verification process](verification.svg)

![Repaired offline replay](replay.svg)

These are explanatory XGraph statecharts. Events name verification milestones
and abstract one browser request at a time; they do not model every concurrent
browser operation. Named guards describe conditions in the source, not executable
implementations. Evidence notes live in each model's `data.meta` fields. Source
hashes identify inspected bytes, including the repair before its first commit.
They are provenance, not model-check results.

No TLA+ specification, TLC run or Everystate result was produced for this
investigation. The proof comes from regressions, real CLI replay and live account
observations. If a later investigation uses formal verification, retain its
specification, rules/configuration, checker version and result metadata in the
repository and distinguish those results from the application tests.

## Recreate the diagrams

From the repository root, print fresh self-contained Stately links with the
repository's Node version; no package installation or Stately account is needed:

```sh
node connectors/whoop/evidence/2026-12-03-replay/view-links.mjs
```

The script reads these committed model files, not a remote account model. Use
the emitted links in the PR and this document.

To render after an edit, use the Stately MCP:

1. Read `verification.xgraph.json` or `replay.xgraph.json` as a JSON object.
2. Call `open_stately_editor` with
   `{ source: { format: "xgraph", content: model }, session: { view: "standalone", mode: "view" } }`.
3. Call `export_machine_image` with
   `{ format: "xgraph", machine: model, imageFormat: "svg" }` and write the
   returned SVG markup to the corresponding `.svg` file.
4. Inspect the rendered branches against the source and tests, update changed
   evidence citations/hashes, and regenerate the links. MCP tool names may have
   the host's namespace prefix.

Rendering/structural acceptance is not verification of application behavior.
Read the model relevant to a failed verification loop before changing it, then
use the owner tests below to decide whether the implementation is repaired.

## Reproduce the verification loop

Start from [TESTING.md](../../../../TESTING.md) and the
[offline verification skill](../../../../.agents/skills/us-verify-data-connectors-offline/SKILL.md).
Use one test suite at a time in a checkout.

### Collector and replay regressions

Run from the repository root:

```sh
scripts/test-sandbox/test-sandbox -- node --import tsx --test connectors/whoop/integration.test.ts connectors/whoop/pilot-fixture.test.ts
```

Run from `packages/polyfill-connectors`:

```sh
../../scripts/test-sandbox/test-sandbox -- node --import tsx --test src/scenario/browser-har-replay-browser.test.ts src/scenario/browser-har-replay.test.ts bin/scenario-verify-strict.test.ts
npm run verify
```

The focused suites passed 32 WHOOP tests and 141 replay-owner tests in the
recorded investigation. The real-browser cases require the pinned browser and
host permission to launch it. The repository test wrapper reports its macOS
isolation limits; do not call that Linux namespace isolation.

| Reproduced fault | Regression/repair owner | Expected after repair |
| --- | --- | --- |
| Open interval loses its known start; pending measurements fail validation | [WHOOP integration tests](../../integration.test.ts) | Preserve known starts, defer incomplete measurements, complete them on saved-state refresh, reject invalid types |
| Persistent startup tab stalls captured-session restoration | [Real-browser HAR tests](../../../../packages/polyfill-connectors/src/scenario/browser-har-replay-browser.test.ts) | Close the fresh replay context's empty startup tab, then restore session before collection |
| Cached newline-flattened security policy stalls response fulfillment | [HAR replay](../../../../packages/polyfill-connectors/src/scenario/browser-har-replay.ts) | Preserve policy values in legal combined headers; ordinary response control still works |
| Uncaptured body is served as an empty successful response | [Real-browser HAR tests](../../../../packages/polyfill-connectors/src/scenario/browser-har-replay-browser.test.ts) | Use complete captures for the same request identity, disclose substitutions, abort a missing-only request |
| Owner assistance can be followed by a false replay PASS | [Strict verifier tests](../../../../packages/polyfill-connectors/bin/scenario-verify-strict.test.ts) | Fail on required owner action even with progress heartbeats; no-assistance control still passes |

For an account-free end-to-end control, run from the repository root:

```sh
proof_parent="$(mktemp -d)"
node .agents/skills/us-verify-data-connectors-offline/run.mjs "$proof_parent/proof"
```

Require `status: "passed"`, two recorded/replayed runs, and tamper rejection at
`record_hash`. The fixture provider must be stopped during replay. That
synthetic control does not establish live WHOOP compatibility.

### Live recording and offline replay

Only run an account-backed collection within the account owner's authorization.
Follow [Agent access](../../../../docs/agent-access.md) and the user's credential policy.
Reuse an authenticated browser profile only when the task's existing log names
its path and the authorization that permits reuse. Otherwise ask the account
owner for the authorized sign-in route. A saved-login lookup is an agent-side
helper, not a reason to add password fields to the connector or persist a
password in an env file. Before capturing, name the private output directory:
HAR, storage state and browser profiles can contain session credentials even
when no password is retrieved. Record their retention and cleanup owner in the
task log; follow the account owner's approval requirements for persistence.

Follow [AUTHORING.md steps 5–7](../../../../AUTHORING.md#steps), adding
`--record-har` for WHOOP. Keep the scenario, HAR, storage state and browser
profile private and outside tracked files. The first run must start empty; the
second must use its saved state. Inspect the provider requests to establish
whether the refresh narrowed its window; the browser driver's generic
changed-request label does not establish that by itself.

Replay the retained scenario against unchanged source/declaration digests:

```sh
node --import tsx packages/polyfill-connectors/bin/scenario-verify.ts whoop /private/path/scenario.json --require-capture-source --json connectors/whoop/evidence/claim.json
```

Require both runs to pass their captured stream/count/hash/checkpoint oracle.
Keep a failed recording unchanged while diagnosing it. A replay-driver repair
can retry that recording; a connector source/manifest change requires a fresh
capture and claim. Commit only the sanitized claim from the account recording.

The retained WHOOP run disclosed 20 requests served from complete same-request
captures after skipping observations whose response bodies were not captured.
That is a diagnostic data-mapping pass, not exact response-sequence replay.
Network isolation on the authoring Mac was process-local. The account snapshots
contained closed day ranges, so open-range/pending behavior is regression-fixture
proven rather than live-proven. An independent smaller-window comparison found
no cycle IDs missing from the recorded initial import for that account/range;
it is not a provider-wide completeness guarantee. Community rendering and
release behavior were not verified.

Finally, run full conformance from the repository root:

```sh
npm --silent run conformance -- whoop --json
```

Preserve a nonzero result. The inherited `coverage: UNKNOWN` is not repaired by
a diagram, a bound claim or a passing replay. Apply the explicit
[maintenance base/head review](../../../../AUTHORING.md#review-an-existing-connector-with-inherited-gaps)
before any merge decision; never relabel the gap as a pass.
