# Setup progress

## Completed

- Reviewed the README, package scripts, and project layout.
- Installed the lockfile-pinned dependencies with `npm.cmd ci` (128 packages; no dependency upgrades).
- Initialized the local SQLite database with `npm.cmd run seed`: 5 users and 400 leads.
- Confirmed the initial migration status: `001_init.sql`, `002_notes.sql`, and `003_notes_content.sql` were applied. The later defect-fix migration run applied `004_backfill_notes_content.sql` and `005_lead_indexes_and_submission_id.sql`; the final check reports no pending migrations.
- Started the API and Vite frontend temporarily and confirmed `GET /api/health` returned `200 {"ok":true}` and `http://127.0.0.1:5173` returned `200`. Both verification processes were stopped afterward.
- Ran the test files explicitly: `node --test test/*.test.js` — 4 passed, 0 failed.

## Setup findings / blockers

- The original `npm test` command was incompatible with Node `v24.13.0` because `node --test test/` attempts to load the directory as a module. It now targets the existing `*.test.js` files and passes.
- `npm` resolves to a blocked PowerShell script in this environment; use `npm.cmd` unless the execution policy is changed.
- `npm.cmd run build` fails only in the restricted sandbox because esbuild/Vite cannot read a parent directory. The Vite development server starts and serves successfully when run outside that restriction.
- Node emits the expected experimental warning for the built-in `node:sqlite` module.

## Scope status

All six reported defects have been fixed with regression coverage. Added forward-only migrations `004` and `005`; the local database has both applied. See `INCIDENTS.md` for root causes, changed files, and verification.
