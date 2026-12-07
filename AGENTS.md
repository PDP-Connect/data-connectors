# data-connectors

Read the files in this repository that a change touches before you edit them. Do not rely on what you remember about it.

For architecture investigations or claims that cross a connector, runtime or installer boundary, use the [System Investigation Guide](docs/system-investigation.md).

Before claiming an access blocker or asking someone for credentials, read
[Agent access](docs/agent-access.md). Check an existing route already authorized
for the task before asking a person to obtain access.

### Contributing

The organization's [CONTRIBUTING.md](https://github.com/PDP-Connect/.github/blob/main/CONTRIBUTING.md) sets the policy. In this repository:

1. Sign off commits (`git commit -s`); unsigned commits are blocked.
2. Disclose AI assistance with an `Assisted-by: AI` trailer (opt-in hook: `PDPP_AI_ASSISTED=1`).
3. Write PRs, issues and comments in technical prose, with no filler and no emojis. Say what changed and why, briefly; write more only for a refactor, a breaking change or an architecture change.
4. Back each claim about the code with a file path or a reason.
5. Make one change per PR.
6. Run `npm run test:fast` while editing and `npm test` before a PR ([TESTING.md](TESTING.md)). A fix needs a test that fails without it.

### Connectors

1. To build or change a connector, follow [AUTHORING.md](AUTHORING.md) in order. Run full `npm run conformance -- <key> --json` at the start and on the final source. Required gaps fail conformance; do not describe them as a pass. For maintenance with inherited gaps, use [base/head review](AUTHORING.md#review-an-existing-connector-with-inherited-gaps), not a blanket `review_ready: true` merge rule. Static summaries and green CI cannot replace the full report.
2. To review a connector PR, follow [CONNECTOR-REVIEW.md](CONNECTOR-REVIEW.md).
3. The rules for runtime, schemas and capture are in [the authoring guide](packages/polyfill-connectors/docs/connector-authoring-guide.md).
4. Never commit a recording. `packages/polyfill-connectors/runs/`, HAR files and browser storage state hold account data and live session credentials. From a run, commit only `connectors/<key>/evidence/claim.json`.
5. Stop and ask the person you work for when a step needs their account, a sign-in, a two-factor code or a CAPTCHA.
6. When one request fails, skip only the streams that depend on it, and end the run only when no remaining stream can be read ([the authoring guide](packages/polyfill-connectors/docs/connector-authoring-guide.md#when-one-step-fails-give-up-only-what-depends-on-it)).

For a synthetic capture and replay proof without provider sign-in, use the [offline Data Connectors verification skill](.agents/skills/us-verify-data-connectors-offline/SKILL.md).
