# Lead Desk incident fixes

## 1. Missing early-morning IST leads

- **Symptom:** The daily summary omitted leads submitted between 12:00 AM and 5:29:59 AM IST.
- **Investigation and root cause:** `digestWindow` constructed its start time without an offset, while its end time used `+05:30`. In the UTC-based server runtime, `YYYY-MM-DDT00:00:00` meant UTC midnight instead of IST midnight. The correct window starts at 18:30 UTC on the previous calendar day, so leads from 12:00 AM through 5:29:59 AM IST were excluded by the original query.
- **Files/functions:** `server/lib/digest.js`, new `server/lib/time.js`.
- **Solution:** `istDayWindow` now creates both bounds at IST midnight and uses an exclusive next-midnight end boundary. The digest uses yesterday's shared window.
- **Regression/verification:** `daily digest uses exact IST boundaries under UTC and Asia/Kolkata runtimes` starts child Node runtimes with each timezone and covers the exact start, early-morning, final-millisecond, and next-day boundaries. The original implementation fails the forced-UTC branch.

## 2. Today's counter resetting

- **Symptom:** The dashboard counter reset across cold starts or between Lambda instances.
- **Investigation and root cause:** `createApp` stored `leadsToday` and its date in process memory. Lambda copies do not share that memory and can be recycled.
- **Files/functions:** `server/app.js` (`GET /api/stats`).
- **Solution:** The endpoint now counts persisted `leads.created_at` values in the current IST window. `005` adds an index for that query.
- **Regression/verification:** `today count is derived from persisted leads after an app restart`; passes.

## 3. Slow leads list

- **Symptom:** Listing leads became progressively slow as the dataset grew.
- **Investigation and root cause:** The route selected leads, then issued one owner query and one notes-count query for every result (N+1 queries).
- **Files/functions:** `server/app.js` (`GET /api/leads`), `server/migrations/005_lead_indexes_and_submission_id.sql`.
- **Solution:** One joined, grouped query supplies owner names and note counts. Added indexes for team/date, date, and note lead IDs.
- **Regression/verification:** `lead list avoids the original N+1 database queries` counts every prepared query during a request (two: authentication plus the joined query); passes.

## 4. Cross-team lead visibility

- **Symptom:** Team managers could list every lead; users with a known ID could retrieve or annotate a lead outside their permitted scope.
- **Investigation and root cause:** `leadScope` treated managers as admins, and detail/note routes looked up leads without applying a scope.
- **Files/functions:** `server/lib/access.js`, `server/app.js` (`GET /api/leads/:id`, `POST /api/leads/:id/notes`).
- **Solution:** Managers are constrained to their own team. Detail and note lookups include the authenticated user's scope and return 404 when inaccessible.
- **Regression/verification:** `managers cannot read or add notes to leads outside their team`; passes.

## 5. Missing notes after migration

- **Symptom:** Existing notes appeared empty after the `content` column migration.
- **Investigation and root cause:** Migration `003` ran `UPDATE ... WHERE content IS NOT NULL`; newly added `content` is NULL, so no legacy `body` values were copied.
- **Files/functions:** new forward-only migration `004_backfill_notes_content.sql`.
- **Solution:** Added a corrective migration that backfills only NULL `content`. Migration `003` remains unedited because it may already be recorded in production.
- **Regression/verification:** `migration backfills note content from existing body values`; passes.

## 6. Duplicate leads and thank-you messages

- **Symptom:** Repeated form submissions created multiple leads and multiple thank-you messages.
- **Investigation and root cause:** `submission_id` was stored but not unique or checked; email was sent before persistence, allowing concurrent retries to send repeatedly. The first remediation persisted the lead first, but a mail failure then caused a retry to be treated as a completed duplicate without retrying delivery.
- **Files/functions:** `server/app.js` (`POST /api/leads`), `server/lib/mailer.js`, and migrations `005`, `006`, and `008`.
- **Solution:** Added a partial unique submission-ID index, durable delivery state, a short delivery claim, and an idempotent local outbox key. A failed delivery clears its claim and returns 503; the same, unchanged submission retries delivery. Completed submissions return a duplicate response without another send, concurrent calls return 202 while delivery is in progress, and changed details with a reused ID return 409.
- **Regression/verification:** `submission ID migration preserves duplicate historical leads`, `repeated submission IDs create one lead and one thank-you message`, `failed thank-you delivery can be retried without duplicate leads or successful emails`, `submission IDs reject edited resubmissions instead of silently losing changes`, and `local outbox honors mail idempotency keys`; pass.

## Follow-up hardening

- **Fresh seed notes:** `seed.js` now writes both legacy `body` and application-read `content`; `fresh migrations and seed produce notes visible through the API` passes.
- **Digest authorization:** `POST /api/internal/digest` accepts either the server-only `x-digest-scheduler-secret` or a signed-in demo admin. `digest_runs` now keys by date and run type, so one scheduled run and one manual admin run are allowed per IST day. `digest endpoint separates scheduler and manual admin runs` passes.
- **Scheduler deployment requirement:** The server must have `DIGEST_SCHEDULER_SECRET` configured as an environment variable. The external scheduler must send its value in the `x-digest-scheduler-secret` HTTP header. Without this configuration, scheduled digest requests return HTTP 401 and no summary email is sent.
- **Input and list safety:** lead and note fields reject invalid types with 400 responses. Optional `limit` (1–100) and `offset` pagination preserve the legacy unpaginated response by default.
- **Migration reliability:** the runner uses `BEGIN IMMEDIATE` with a SQLite busy timeout, and reloads migration state inside the lock. `concurrent migration processes apply each migration only once` passes.

## Final verification

`npm.cmd test`: 20 passed, 0 failed. Fresh seeding produced 5 users, 400 leads, and 399 notes with non-empty `content`; migrations had no pending work; the production build passed; and `npm audit --omit=dev --audit-level=high` found 0 vulnerabilities.

## Known limitations

- A 503 after a thank-you mail failure means the lead was saved but delivery is not background-queued; the client must retry the same unchanged submission ID. The prior wording that delivery “will retry” was misleading.
- Reusing that submission ID with edited details, including after a failed delivery, returns 409. The user must intentionally submit a new ID for a corrected enquiry.
- Migration `006` initializes delivery state as NULL for historical leads. A replay of a historical submission ID can therefore trigger a thank-you delivery because prior delivery history was not stored.
- The API supports optional `limit`/`offset`, but the current frontend does not send pagination parameters and still renders the default full list.
- The scheduler secret protects automated calls, but the development `x-user-id` selector remains a demo-only identity mechanism and must be replaced by real authentication in production.
