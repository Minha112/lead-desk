import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../server/db.js';
import { runDigest } from '../server/lib/digest.js';
import { createMailer } from '../server/lib/mailer.js';
import { startTestServer, addUser } from './helpers.js';

const DAY_AFTER = new Date('2026-05-02T03:30:00.000Z'); // 9:00 AM IST

test('daily digest includes leads submitted late in the previous IST day', async () => {
  const db = openDb(':memory:');
  migrate(db);
  db.prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)').run(
    'Late lead', 'late@test.example', 'Hello', 'sales', '2026-05-01T18:00:00.000Z', // 11:30 PM IST
  );
  const result = await runDigest(db, createMailer(db, { delayMs: 0 }), DAY_AFTER);
  assert.equal(result.date, '2026-05-01');
  assert.equal(result.count, 1);
  assert.equal(result.leads[0].name, 'Late lead');
});

test('today count is derived from persisted leads after an app restart', async () => {
  const db = openDb(':memory:');
  const clock = () => new Date();
  const first = await startTestServer({ db, clock });
  try {
    await first.request('/api/leads', {
      method: 'POST', body: { name: 'Persisted', email: 'persisted@test.example', message: 'Hello' },
    });
  } finally {
    await first.close();
  }
  const restarted = await startTestServer({ db, clock });
  try {
    const stats = await restarted.request('/api/stats');
    assert.deepEqual(stats.body, { leadsToday: 1 });
  } finally {
    await restarted.close();
  }
});

test('lead list uses one joined query and returns owner and note counts', async () => {
  const rawDb = openDb(':memory:');
  let selectStatements = 0;
  const db = new Proxy(rawDb, {
    get(target, property) {
      const value = Reflect.get(target, property);
      if (property === 'prepare') return (sql) => {
        if (/FROM leads/i.test(sql)) selectStatements += 1;
        return target.prepare(sql);
      };
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const t = await startTestServer({ db });
  addUser(rawDb, { id: 1, role: 'admin', team: 'sales' });
  addUser(rawDb, { id: 2, role: 'member', team: 'sales' });
  const lead = rawDb.prepare('INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)').run('A', 'a@test.example', 'Hi', 'sales', 2);
  rawDb.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(lead.lastInsertRowid, 2, 'One', 'One');
  rawDb.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(lead.lastInsertRowid, 2, 'Two', 'Two');
  selectStatements = 0;
  try {
    const res = await t.request('/api/leads', { userId: 1 });
    assert.equal(res.status, 200);
    assert.equal(selectStatements, 1);
    assert.deepEqual(res.body.map(({ owner_name, notes_count }) => ({ owner_name, notes_count })), [{ owner_name: 'User 2', notes_count: 2 }]);
  } finally {
    await t.close();
  }
});

test('managers cannot read or add notes to leads outside their team', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'manager', team: 'sales' });
  addUser(t.db, { id: 2, role: 'member', team: 'accounts' });
  const result = t.db.prepare('INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)').run(
    'Accounts lead', 'accounts@test.example', 'Private', 'accounts', 2,
  );
  const id = Number(result.lastInsertRowid);
  try {
    assert.deepEqual((await t.request('/api/leads', { userId: 1 })).body, []);
    assert.equal((await t.request(`/api/leads/${id}`, { userId: 1 })).status, 404);
    assert.equal((await t.request(`/api/leads/${id}/notes`, { method: 'POST', userId: 1, body: { text: 'No access' } })).status, 404);
  } finally {
    await t.close();
  }
});

test('migration backfills note content from existing body values', () => {
  const db = openDb(':memory:');
  db.exec(`
    CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, role TEXT NOT NULL, team TEXT NOT NULL);
    CREATE TABLE leads (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, phone TEXT, message TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'website', team TEXT NOT NULL, owner_id INTEGER, submission_id TEXT, created_at TEXT NOT NULL DEFAULT '');
    CREATE TABLE notes (id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL, author_id INTEGER NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL, content TEXT);
    INSERT INTO schema_migrations VALUES ('001_init.sql', '2026-01-01T00:00:00.000Z'), ('002_notes.sql', '2026-01-01T00:00:00.000Z'), ('003_notes_content.sql', '2026-01-01T00:00:00.000Z');
    INSERT INTO notes VALUES (1, 1, 1, 'Existing note', '2026-01-01T00:00:00.000Z', NULL);
  `);
  migrate(db);
  assert.equal(db.prepare('SELECT content FROM notes WHERE id = 1').get().content, 'Existing note');
});

test('submission ID migration preserves duplicate historical leads', () => {
  const db = openDb(':memory:');
  db.exec(`
    CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, role TEXT NOT NULL, team TEXT NOT NULL);
    CREATE TABLE leads (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, phone TEXT, message TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'website', team TEXT NOT NULL, owner_id INTEGER, submission_id TEXT, created_at TEXT NOT NULL DEFAULT '');
    CREATE TABLE notes (id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL, author_id INTEGER NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL, content TEXT);
    INSERT INTO schema_migrations VALUES ('001_init.sql', '2026-01-01T00:00:00.000Z'), ('002_notes.sql', '2026-01-01T00:00:00.000Z'), ('003_notes_content.sql', '2026-01-01T00:00:00.000Z'), ('004_backfill_notes_content.sql', '2026-01-01T00:00:00.000Z');
    INSERT INTO leads (id, name, email, message, team, submission_id, created_at) VALUES
      (1, 'First', 'first@test.example', 'One', 'sales', 'same-key', '2026-01-01T00:00:00.000Z'),
      (2, 'Second', 'second@test.example', 'Two', 'sales', 'same-key', '2026-01-01T00:01:00.000Z');
  `);
  migrate(db);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM leads').get().count, 2);
  assert.deepEqual(db.prepare('SELECT id, submission_id FROM leads ORDER BY id').all().map(({ id, submission_id }) => ({ id, submission_id })), [
    { id: 1, submission_id: 'same-key' },
    { id: 2, submission_id: null },
  ]);
});

test('repeated submission IDs create one lead and one thank-you message', async () => {
  const t = await startTestServer();
  const body = { name: 'Retry', email: 'retry@test.example', message: 'Please help', submission_id: 'retry-123' };
  try {
    const [first, second] = await Promise.all([
      t.request('/api/leads', { method: 'POST', body }),
      t.request('/api/leads', { method: 'POST', body }),
    ]);
    assert.deepEqual([first.status, second.status].sort(), [200, 201]);
    assert.equal(first.body.id, second.body.id);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS count FROM leads').get().count, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS count FROM outbox').get().count, 1);
  } finally {
    await t.close();
  }
});
