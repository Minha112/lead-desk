# Lead Desk incident fixes

## 1. Missing late-night leads

- **Symptom:** The daily summary omitted leads submitted late in the prior IST day.
- **Investigation and root cause:** `digestWindow` constructed its start time without an offset, while its end time used `+05:30`. On a non-IST host, the resulting range began at host-local midnight and excluded the first 5.5 hours of the IST day.
- **Files/functions:** `server/lib/digest.js`, new `server/lib/time.js`.
- **Solution:** `istDayWindow` now creates both bounds at IST midnight and uses an exclusive next-midnight end boundary. The digest uses yesterday's shared window.
- **Regression/verification:** `daily digest includes leads submitted late in the previous IST day`; passes.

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
- **Regression/verification:** `lead list uses one joined query and returns owner and note counts`; passes.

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
- **Investigation and root cause:** `submission_id` was stored but not unique or checked; email was sent before persistence, allowing concurrent retries to send repeatedly.
- **Files/functions:** `server/app.js` (`POST /api/leads`), `server/migrations/005_lead_indexes_and_submission_id.sql`.
- **Solution:** Added a partial unique submission-ID index and insert-or-ignore handling; only a new insert sends mail. Existing duplicate historical IDs are safely retained as leads, with duplicate idempotency keys cleared before the index is created.
- **Regression/verification:** `submission ID migration preserves duplicate historical leads` and `repeated submission IDs create one lead and one thank-you message`; pass.

## Final verification

`node --test test/*.test.js`: 11 passed, 0 failed. The package test script now targets the same test files, restoring `npm test` compatibility with Node 24.
