import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { syncDashboard } from '../scripts/sync-cloudflare-dashboard.mjs';

test('dashboard sync creates the month, updates corrections, and refuses conflicting rows', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE months (month_key TEXT PRIMARY KEY, year INTEGER, month INTEGER,
      recorded_hours_seconds INTEGER, is_incomplete INTEGER, closed_at TEXT, official_gmv_cents INTEGER,
      created_at TEXT, updated_at TEXT);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, month_key TEXT, session_date TEXT, platform TEXT,
      start_time TEXT, end_time TEXT, duration_seconds INTEGER, gmv_cents INTEGER, notes TEXT,
      source TEXT, created_at TEXT, updated_at TEXT);
  `);
  const fakeApi = async (_url, options) => {
    const { batch } = JSON.parse(options.body);
    const result = batch.map(({ sql, params }) => ({
      success: true,
      results: sql.startsWith('SELECT') ? db.prepare(sql).all(...params) : (db.prepare(sql).run(...params), [])
    }));
    return Response.json({ success: true, result });
  };
  const env = { ADRISHA_D1_ACCOUNT_ID: 'a'.repeat(32), ADRISHA_D1_API_TOKEN: 'unit-test' };
  const month = { period: '2026-12', status: 'open', approvedPayrollSeconds: 0, sessions: [] };
  const sync = () => syncDashboard(month, env, fakeApi);
  await sync();
  assert.equal(db.prepare('SELECT recorded_hours_seconds FROM months').get().recorded_hours_seconds, 0);
  month.sessions.push({ id: '2026-12-01-s01', date: '2026-12-01', startTime: '20:00',
    endTime: '00:00', durationSeconds: 14400, gmvCents: 12000, notes: 'Shopee' });
  month.approvedPayrollSeconds = 14400;
  await sync();
  await sync();
  month.sessions[0].gmvCents = 12500;
  await sync();
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM sessions').get().count, 1);
  assert.equal(db.prepare('SELECT gmv_cents FROM sessions').get().gmv_cents, 12500);
  assert.equal(db.prepare('SELECT platform FROM sessions').get().platform, 'shopee');
  db.exec("UPDATE months SET closed_at = 'closed'");
  month.sessions[0].gmvCents = 13000;
  await assert.rejects(sync, /closed or has conflicting records/);
  db.exec("UPDATE months SET closed_at = NULL; INSERT INTO sessions(id, month_key) VALUES ('manual', 'eskayvie_2026_12')");
  await assert.rejects(sync, /closed or has conflicting records/);
  assert.equal(db.prepare('SELECT gmv_cents FROM sessions WHERE id != ?').get('manual').gmv_cents, 12500);
  db.close();
});
