CREATE INDEX IF NOT EXISTS idx_leads_created_at ON leads(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_leads_team_created_at ON leads(team, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notes_lead_id ON notes(lead_id);

-- Existing retries may have reused a submission ID before it was protected.
-- Keep every historical lead, retaining the key only on its first occurrence.
UPDATE leads
SET submission_id = NULL
WHERE submission_id IS NOT NULL
  AND id NOT IN (
    SELECT MIN(id) FROM leads WHERE submission_id IS NOT NULL GROUP BY submission_id
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id ON leads(submission_id) WHERE submission_id IS NOT NULL;
