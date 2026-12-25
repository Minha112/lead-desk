import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { createMailer } from './lib/mailer.js';
import { leadScope } from './lib/access.js';
import { digestWindow, runDigest } from './lib/digest.js';
import { istDayWindow } from './lib/time.js';

const TEAMS = ['sales', 'accounts'];

export function createApp({ db, mailer = createMailer(db), clock = () => new Date(), schedulerSecret = process.env.DIGEST_SCHEDULER_SECRET } = {}) {
  const app = express();
  app.use(express.json());

  function currentUser(req) {
    const id = Number(req.get('x-user-id'));
    if (!id) return null;
    return db.prepare('SELECT * FROM users WHERE id = ?').get(id) ?? null;
  }

  function requireUser(req, res, next) {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in' });
    req.user = user;
    next();
  }

  function schedulerIsAuthorized(req) {
    const supplied = req.get('x-digest-scheduler-secret');
    if (!schedulerSecret || !supplied) return false;
    const expected = Buffer.from(schedulerSecret);
    const actual = Buffer.from(supplied);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  function leadInput(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'A JSON object is required' };
    const { name, email, phone, message, team, submission_id } = body;
    if (typeof name !== 'string' || typeof email !== 'string' || typeof message !== 'string') {
      return { error: 'Name, email and message must be strings' };
    }
    if (!name.trim() || !email.includes('@') || !message.trim()) {
      return { error: 'Name, a valid email and a message are required' };
    }
    if (phone != null && typeof phone !== 'string') return { error: 'Phone must be a string' };
    if (team != null && typeof team !== 'string') return { error: 'Team must be a string' };
    if (submission_id != null && typeof submission_id !== 'string') return { error: 'Submission ID must be a string' };
    return {
      value: {
        name: name.trim(), email: email.trim(), phone: phone?.trim() || null, message: message.trim(),
        team: TEAMS.includes(team) ? team : 'sales', submissionId: submission_id?.trim() || null,
      },
    };
  }

  function sameSubmission(lead, input) {
    return lead.name === input.name && lead.email === input.email && lead.phone === input.phone
      && lead.message === input.message && lead.team === input.team;
  }

  async function deliverThankYou(lead) {
    const claimedAt = clock().toISOString();
    const leaseExpiredAt = new Date(clock().getTime() - 5 * 60 * 1000).toISOString();
    const claim = db.prepare(
      `UPDATE leads SET thank_you_claimed_at = ?
       WHERE id = ? AND thank_you_sent_at IS NULL
       AND (thank_you_claimed_at IS NULL OR thank_you_claimed_at < ?)`,
    ).run(claimedAt, lead.id, leaseExpiredAt);
    if (claim.changes === 0) return lead.thank_you_sent_at ? { sent: true } : { pending: true };

    try {
      await mailer.send({
        to: lead.email,
        subject: 'Thanks for your enquiry',
        body: `Hi ${lead.name}, thanks for getting in touch. Our ${lead.team} team will reply shortly.`,
        idempotencyKey: `lead-thank-you-${lead.id}`,
      });
    } catch (err) {
      db.prepare('UPDATE leads SET thank_you_claimed_at = NULL WHERE id = ? AND thank_you_sent_at IS NULL').run(lead.id);
      return { error: err };
    }

    db.prepare('UPDATE leads SET thank_you_sent_at = ?, thank_you_claimed_at = NULL WHERE id = ?').run(clock().toISOString(), lead.id);
    return { sent: true };
  }

  function pagination(req) {
    if (req.query.limit === undefined && req.query.offset === undefined) return { params: [], sql: '' };
    const limit = Number(req.query.limit ?? 100);
    const offset = Number(req.query.offset ?? 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0) return null;
    return { params: [limit, offset], sql: ' LIMIT ? OFFSET ?' };
  }

  app.get('/api/health', (req, res) => res.json({ ok: true }));

  app.get('/api/users', (req, res) => {
    res.json(db.prepare('SELECT id, name, role, team FROM users ORDER BY id').all());
  });

  // Public enquiry form.
  app.post('/api/leads', async (req, res) => {
    const parsed = leadInput(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const input = parsed.value;
    const result = db
      .prepare('INSERT OR IGNORE INTO leads (name, email, phone, message, team, submission_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(input.name, input.email, input.phone, input.message, input.team, input.submissionId);

    let lead;
    let duplicate = false;
    if (result.changes === 0) {
      lead = db.prepare('SELECT * FROM leads WHERE submission_id = ?').get(input.submissionId);
      if (!lead || !sameSubmission(lead, input)) return res.status(409).json({ error: 'Submission ID was already used with different lead details' });
      duplicate = true;
    } else {
      lead = db.prepare('SELECT * FROM leads WHERE id = ?').get(Number(result.lastInsertRowid));
    }

    const delivery = await deliverThankYou(lead);
    if (delivery.error) return res.status(503).json({ error: 'Lead saved; thank-you email delivery will retry with the same submission ID' });
    if (delivery.pending) return res.status(202).json({ id: lead.id, pending: true });

    res.status(duplicate ? 200 : 201).json({ id: lead.id, ...(duplicate ? { duplicate: true } : {}) });
  });

  app.get('/api/stats', (req, res) => {
    const { start, end } = istDayWindow(clock());
    const { count } = db.prepare('SELECT COUNT(*) AS count FROM leads WHERE created_at >= ? AND created_at < ?').get(start.toISOString(), end.toISOString());
    res.json({ leadsToday: count });
  });

  app.get('/api/leads', requireUser, (req, res) => {
    const scope = leadScope(req.user);
    const page = pagination(req);
    if (!page) return res.status(400).json({ error: 'limit must be 1-100 and offset must be non-negative integers' });
    const rows = db
      .prepare(`SELECT leads.*, users.name AS owner_name, COUNT(notes.id) AS notes_count
        FROM leads
        LEFT JOIN users ON users.id = leads.owner_id
        LEFT JOIN notes ON notes.lead_id = leads.id
        WHERE ${scope.where}
        GROUP BY leads.id
        ORDER BY leads.created_at DESC${page.sql}`)
      .all(...scope.params, ...page.params);
    res.json(rows);
  });

  app.get('/api/leads/:id', requireUser, (req, res) => {
    const scope = leadScope(req.user);
    const lead = db.prepare(`SELECT * FROM leads WHERE id = ? AND ${scope.where}`).get(Number(req.params.id), ...scope.params);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const notes = db
      .prepare(
        `SELECT notes.id, notes.content AS text, notes.created_at, users.name AS author
         FROM notes JOIN users ON users.id = notes.author_id
         WHERE notes.lead_id = ? ORDER BY notes.created_at`,
      )
      .all(lead.id);

    res.json({ ...lead, notes });
  });

  app.post('/api/leads/:id/notes', requireUser, (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) return res.status(400).json({ error: 'Note text is required' });
    const scope = leadScope(req.user);
    const lead = db.prepare(`SELECT id FROM leads WHERE id = ? AND ${scope.where}`).get(Number(req.params.id), ...scope.params);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const result = db
      .prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)')
      .run(lead.id, req.user.id, text, text);
    res.status(201).json({ id: Number(result.lastInsertRowid) });
  });

  // Called by the scheduler every morning at 9:00 AM IST, or manually by an admin.
  app.post('/api/internal/digest', async (req, res) => {
    const runType = schedulerIsAuthorized(req) ? 'scheduled' : 'manual';
    if (runType === 'manual') {
      const user = currentUser(req);
      if (!user) return res.status(401).json({ error: 'Scheduler secret or admin sign-in required' });
      if (user.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
    }
    const { ymd } = digestWindow(clock());
    const claimed = db.prepare('INSERT OR IGNORE INTO digest_runs (run_date, run_type) VALUES (?, ?)').run(ymd, runType);
    if (claimed.changes === 0) return res.status(409).json({ error: `${runType === 'scheduled' ? 'Scheduled' : 'Manual'} digest already generated for this day` });
    try {
      res.json(await runDigest(db, mailer, clock()));
    } catch (err) {
      db.prepare('DELETE FROM digest_runs WHERE run_date = ? AND run_type = ?').run(ymd, runType);
      throw err;
    }
  });

  return app;
}
