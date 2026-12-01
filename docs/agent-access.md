# Agent access

Check the operation and the available route before asking a person for access.
This map grants no new permissions. Use only identities and actions already
authorized for the task, and never print tokens or read credential files.

## GitHub

Repository membership, a connector integration, and the configured `gh` CLI can
have different permissions. Successful reading does not prove write access, and
an integration's `403 Resource not accessible by integration` does not establish
that the user lacks access.

For repository reads, use the connected GitHub tools or the existing CLI:

```sh
gh api repos/PDP-Connect/data-connectors --jq .permissions
gh pr view <number> --repo PDP-Connect/data-connectors
gh pr checks <number> --repo PDP-Connect/data-connectors
```

If a connector cannot perform an authorized edit or merge, use an already
configured CLI account when available and already authorized for the task.
Keep the same repository, operation and task authority. Do not reauthenticate,
switch CLI accounts, retrieve tokens, broaden scopes or ask
someone to do the operation merely because one interface denied it. Use an
expected-head check when merging. A push request does not authorize a merge.

If both existing routes fail, report the exact operation, interface, repository
and error. Distinguish authentication, repository authorization, branch policy
and execution-sandbox denial; they require different remedies. A sandbox denial
uses the execution tool's normal approval path, not a new credential.

## Local collector proof

Claude Code and Codex collectors read local files. Coverage fixtures and
conformance tests use disposable source directories, with no provider sign-in,
personal transcripts or Docker requirement. Start with the filesystem drivers in
`connectors/_conformance/local-files-driver.ts` and the normal conformance command.
The [offline verification skill](../.agents/skills/us-verify-data-connectors-offline/SKILL.md)
owns the account-free scenario-tool proof and its preflight.

A synthetic fixture proves the behavior it exercises. A replay claim must name
its source and streams; it does not establish every stream against a live
account. Only request account access when that specific proof is required and
cannot be produced from an authorized disposable source. Follow AGENTS.md for
sign-in and account-data boundaries.
