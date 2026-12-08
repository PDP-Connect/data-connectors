# Synthetic claude.ai response bodies

Every value here is fictional. These bodies drive `profile-projects.test.ts`.

What is confirmed about the real endpoints, and how:

- `GET /api/organizations/{org}/projects` returns a JSON array of project objects keyed by `uuid` and `name`. `GET …/projects/{id}/docs` returns a JSON array of documents whose file name key is `file_name`. connector-factory's Claude canary seeder (`src/accounts/claude.ts`, `PROJECT_SEED_SOURCE`) read and wrote these endpoints successfully against a real account on 2026-11-04.
- The export's project files (`connectors/anthropic/parsers.ts`, module note) carry `uuid`, `name`, `description`, `created_at`, `updated_at`, `creator`, `is_private`, `is_starter_project` and `prompt_template`. The live parser reads the same keys from the list entry merged with `GET …/projects/{id}`.
- `GET /api/account` returns an object with `uuid` and `email_address` (same seeder). `full_name` and `memberships[].organization.uuid` are assumed from the web app; when either is missing, the record says so (`metadata_status`), never guesses.

Not yet confirmed against a live session: whether the project list is paged, which of the project keys come only from the detail endpoint, and whether documents carry `updated_at`.
