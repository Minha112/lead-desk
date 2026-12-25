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

## Audit follow-up

- Confirmed and fixed fresh-seed note visibility, retry-safe thank-you delivery, UTC/IST boundary coverage, complete N+1 query measurement, digest authorization, field-type validation, and concurrent migration locking.
- Added migrations `006_lead_delivery_state.sql`, `007_digest_runs.sql`, and `008_outbox_idempotency.sql`; final migration check reports no pending work.
- Added opt-in `limit`/`offset` pagination without changing the default leads-list response.
- Final verification: 20 tests passed, a fresh temporary seed produced 5 users/400 leads/399 notes with populated note content, production build passed, and npm audit found 0 vulnerabilities.

## Scheduler follow-up

- Added `DIGEST_SCHEDULER_SECRET` authentication for automated digest requests. Manual dashboard digest runs remain admin-only and use a separate per-day run type.
- Added migration `009_digest_run_types.sql` to preserve existing automatic-run history while allowing one manual run per IST day.
- Digest regression coverage now forces both UTC and Asia/Kolkata runtimes; all 20 tests pass.
- Documented retry, historical-delivery, corrected-submission, and frontend-pagination limitations in `INCIDENTS.md`.
