import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, migrate } from '../server/db.js';
import { createMailer } from '../server/lib/mailer.js';
import { seed } from '../server/seed.js';
import { startTestServer, addUser } from './helpers.js';

const DAY_AFTER = new Date('2026-05-02T03:30:00.000Z'); // 9:00 AM IST

function migrateInProcess(path) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      '--input-type=module', '--eval',
      "import { openDb, migrate } from './server/db.js'; const db = openDb(process.argv[1]); migrate(db);",
      path,
    ], { cwd: process.cwd() });
    let stderr = '';
    child.stderr.on('data', (data) => { stderr += data; });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(stderr)));
  });
}

function digestInTimezone(timeZone) {
  return new Promise((resolve, reject) => {
    const script = `
      import { openDb, migrate } from './server/db.js';
      import { runDigest } from './server/lib/digest.js';
      import { createMailer } from './server/lib/mailer.js';
      const db = openDb(':memory:');
      migrate(db);
      const insert = db.prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)');
      insert.run('Start', 'start@test.example', 'Hello', 'sales', '2026-04-30T18:30:00.000Z');
      insert.run('Early', 'early@test.example', 'Hello', 'sales', '2026-04-30T23:59:59.999Z');
      insert.run('End', 'end@test.example', 'Hello', 'sales', '2026-05-01T18:29:59.999Z');
      insert.run('Next day', 'next@test.example', 'Hello', 'sales', '2026-05-01T18:30:00.000Z');
      const result = await runDigest(db, createMailer(db, { delayMs: 0 }), new Date('2026-05-02T03:30:00.000Z'));
      console.log(JSON.stringify(result.leads.map((lead) => lead.name)));
    `;
    const child = spawn(process.execPath, ['--input-type=module', '--eval', script], { cwd: process.cwd(), env: { ...process.env, TZ: timeZone } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data) => { stdout += data; });
    child.stderr.on('data', (data) => { stderr += data; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(stderr));
      resolve(JSON.parse(stdout));
    });
  });
}

test('daily digest uses exact IST boundaries under UTC and Asia/Kolkata runtimes', async () => {
  const expected = ['Start', 'Early', 'End'];
  assert.deepEqual(await digestInTimezone('UTC'), expected);
  assert.deepEqual(await digestInTimezone('Asia/Kolkata'), expected);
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

test('lead list avoids the original N+1 database queries', async () => {
  const rawDb = openDb(':memory:');
  let selectStatements = 0;
  const db = new Proxy(rawDb, {
    get(target, property) {
      const value = Reflect.get(target, property);
      if (property === 'prepare') return (sql) => {
        selectStatements += 1;
        return target.prepare(sql);
      };
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const t = await startTestServer({ db });
  addUser(rawDb, { id: 1, role: 'admin', team: 'sales' });
  addUser(rawDb, { id: 2, role: 'member', team: 'sales' });
  const lead = rawDb.prepare('INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)').run('A', 'a@test.example', 'Hi', 'sales', 2);
  const second = rawDb.prepare('INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)').run('B', 'b@test.example', 'Hi', 'sales', 2);
  rawDb.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(lead.lastInsertRowid, 2, 'One', 'One');
  rawDb.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(second.lastInsertRowid, 2, 'Two', 'Two');
  selectStatements = 0;
  try {
    const res = await t.request('/api/leads', { userId: 1 });
    assert.equal(res.status, 200);
    assert.equal(selectStatements, 2); // user lookup plus one joined list query; original code used six.
    assert.deepEqual(res.body.map(({ owner_name, notes_count }) => ({ owner_name, notes_count })), [
      { owner_name: 'User 2', notes_count: 1 }, { owner_name: 'User 2', notes_count: 1 },
    ]);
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
    CREATE TABLE outbox (id INTEGER PRIMARY KEY, to_addr TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT '');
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
    CREATE TABLE outbox (id INTEGER PRIMARY KEY, to_addr TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT '');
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
    assert.deepEqual([first.status, second.status].sort(), [201, 202]);
    assert.equal(first.body.id, second.body.id);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS count FROM leads').get().count, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS count FROM outbox').get().count, 1);
    assert.equal((await t.request('/api/leads', { method: 'POST', body })).status, 200);
  } finally {
    await t.close();
  }
});

test('failed thank-you delivery can be retried without duplicate leads or successful emails', async () => {
  let attempts = 0;
  let successfulSends = 0;
  const mailer = {
    async send() {
      attempts += 1;
      if (attempts === 1) throw new Error('provider unavailable');
      successfulSends += 1;
    },
  };
  const t = await startTestServer({ mailer });
  const body = { name: 'Retry', email: 'retry@test.example', message: 'Please help', submission_id: 'delivery-retry-1' };
  try {
    const failed = await t.request('/api/leads', { method: 'POST', body });
    assert.equal(failed.status, 503);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS count FROM leads').get().count, 1);
    assert.equal(t.db.prepare('SELECT thank_you_sent_at FROM leads').get().thank_you_sent_at, null);

    const retried = await t.request('/api/leads', { method: 'POST', body });
    assert.equal(retried.status, 200);
    assert.equal(successfulSends, 1);
    assert.ok(t.db.prepare('SELECT thank_you_sent_at FROM leads').get().thank_you_sent_at);

    const repeated = await t.request('/api/leads', { method: 'POST', body });
    assert.equal(repeated.status, 200);
    assert.equal(attempts, 2);
    assert.equal(successfulSends, 1);
  } finally {
    await t.close();
  }
});

test('submission IDs reject edited resubmissions instead of silently losing changes', async () => {
  const t = await startTestServer();
  const body = { name: 'Original', email: 'original@test.example', message: 'First message', submission_id: 'edit-1' };
  try {
    assert.equal((await t.request('/api/leads', { method: 'POST', body })).status, 201);
    const edited = await t.request('/api/leads', { method: 'POST', body: { ...body, message: 'Corrected message' } });
    assert.equal(edited.status, 409);
    assert.equal(t.db.prepare('SELECT message FROM leads').get().message, 'First message');
  } finally {
    await t.close();
  }
});

test('fresh migrations and seed produce notes visible through the API', async () => {
  const db = openDb(':memory:');
  migrate(db);
  assert.equal(seed(db, Date.parse('2026-05-02T03:30:00.000Z')), true);
  const t = await startTestServer({ db });
  try {
    const lead = db.prepare('SELECT id FROM leads WHERE id IN (SELECT lead_id FROM notes) LIMIT 1').get();
    const detail = await t.request(`/api/leads/${lead.id}`, { userId: 1 });
    assert.equal(detail.status, 200);
    assert.ok(detail.body.notes.length > 0);
    assert.ok(detail.body.notes.every((note) => typeof note.text === 'string' && note.text.length > 0));
  } finally {
    await t.close();
  }
});

test('today counter excludes leads from yesterday', async () => {
  const db = openDb(':memory:');
  const clock = () => new Date('2026-05-02T03:30:00.000Z');
  const t = await startTestServer({ db, clock });
  db.prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)').run(
    'Yesterday', 'yesterday@test.example', 'Hi', 'sales', '2026-04-30T18:30:00.000Z',
  );
  try {
    assert.deepEqual((await t.request('/api/stats')).body, { leadsToday: 0 });
  } finally {
    await t.close();
  }
});

test('members cannot access leads assigned to another teammate', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'member', team: 'sales' });
  addUser(t.db, { id: 2, role: 'member', team: 'sales' });
  const other = t.db.prepare('INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)').run(
    'Private', 'private@test.example', 'Hi', 'sales', 2,
  );
  t.db.prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)').run('Unassigned', 'open@test.example', 'Hi', 'sales');
  try {
    assert.equal((await t.request('/api/leads', { userId: 1 })).body.length, 1);
    assert.equal((await t.request(`/api/leads/${other.lastInsertRowid}`, { userId: 1 })).status, 404);
    assert.equal((await t.request(`/api/leads/${other.lastInsertRowid}/notes`, { method: 'POST', userId: 1, body: { text: 'No' } })).status, 404);
  } finally {
    await t.close();
  }
});

test('digest endpoint separates scheduler and manual admin runs', async () => {
  const secret = 'test-scheduler-secret';
  const t = await startTestServer({ clock: () => DAY_AFTER, schedulerSecret: secret });
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
  try {
    assert.equal((await t.request('/api/internal/digest', { method: 'POST' })).status, 401);
    assert.equal((await t.request('/api/internal/digest', { method: 'POST', headers: { 'x-digest-scheduler-secret': 'wrong' } })).status, 401);
    assert.equal((await t.request('/api/internal/digest', { method: 'POST', userId: 2 })).status, 403);
    assert.equal((await t.request('/api/internal/digest', { method: 'POST', headers: { 'x-digest-scheduler-secret': secret } })).status, 200);
    assert.equal((await t.request('/api/internal/digest', { method: 'POST', headers: { 'x-digest-scheduler-secret': secret } })).status, 409);
    assert.equal((await t.request('/api/internal/digest', { method: 'POST', userId: 1 })).status, 200);
    assert.equal((await t.request('/api/internal/digest', { method: 'POST', userId: 1 })).status, 409);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS count FROM outbox').get().count, 2);
  } finally {
    await t.close();
  }
});

test('lead input rejects invalid field types and supports opt-in pagination', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  try {
    for (const body of [
      { name: ['A'], email: 'a@test.example', message: 'Hi' },
      { name: 'A', email: 'a@test.example', message: 'Hi', phone: 123 },
      { name: 'A', email: 'a@test.example', message: 'Hi', team: {} },
      { name: 'A', email: 'a@test.example', message: 'Hi', submission_id: 1 },
    ]) assert.equal((await t.request('/api/leads', { method: 'POST', body })).status, 400);
    for (const name of ['A', 'B']) {
      await t.request('/api/leads', { method: 'POST', body: { name, email: `${name}@test.example`, message: 'Hi' } });
    }
    assert.equal((await t.request('/api/leads?limit=1&offset=0', { userId: 1 })).body.length, 1);
    assert.equal((await t.request('/api/leads?limit=101', { userId: 1 })).status, 400);
  } finally {
    await t.close();
  }
});

test('concurrent migration processes apply each migration only once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lead-desk-migrations-'));
  const path = join(directory, 'lead-desk.db');
  let db;
  try {
    await Promise.all([migrateInProcess(path), migrateInProcess(path)]);
    db = openDb(path);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get().count, 9);
  } finally {
    db?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('local outbox honors mail idempotency keys', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const mailer = createMailer(db, { delayMs: 0 });
  await mailer.send({ to: 'a@test.example', subject: 'Thanks', body: 'Hello', idempotencyKey: 'lead-1' });
  await mailer.send({ to: 'a@test.example', subject: 'Thanks', body: 'Hello', idempotencyKey: 'lead-1' });
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM outbox').get().count, 1);
});
