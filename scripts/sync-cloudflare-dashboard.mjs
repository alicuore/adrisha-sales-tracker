import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const databaseId = 'af9ee05b-2e31-4347-a1ec-387d06dffa8b';

function dashboardSession(session, monthKey) {
  const notes = session.notes || '';
  const platform = /\bshopee\b/i.test(notes) ? 'shopee' : /\btiktok\b/i.test(notes) ? 'tiktok' : 'unknown';
  return {
    id: `${monthKey}:github:${session.id}`,
    date: session.date,
    platform,
    start: session.startTime || null,
    end: session.endTime || null,
    seconds: session.durationSeconds,
    cents: session.gmvCents,
    notes: notes || null
  };
}

export function dashboardBatch(month, now = new Date().toISOString()) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month.period) || month.status !== 'open') {
    throw new Error('Cloudflare sync requires the active open month.');
  }
  const [year, monthNumber] = month.period.split('-').map(Number);
  const monthKey = `eskayvie_${year}_${monthNumber}`;
  const expected = month.sessions.map(session => dashboardSession(session, monthKey));
  const rows = JSON.stringify(expected);
  const eligible = `EXISTS (
    SELECT 1 FROM months m WHERE m.month_key = ? AND m.closed_at IS NULL
      AND m.official_gmv_cents IS NULL AND m.is_incomplete = 0
  ) AND NOT EXISTS (
    SELECT 1 FROM sessions existing
    WHERE existing.month_key = ? AND NOT EXISTS (
      SELECT 1 FROM json_each(?) incoming WHERE json_extract(incoming.value, '$.id') = existing.id
    )
  )`;
  return {
    expected,
    batch: [
      {
        sql: `INSERT INTO months (month_key, year, month, recorded_hours_seconds, is_incomplete, created_at, updated_at)
          SELECT ?, ?, ?, 0, 0, ?, ?
          WHERE NOT EXISTS (SELECT 1 FROM months WHERE year = ? AND month = ?)
          ON CONFLICT(month_key) DO NOTHING`,
        params: [monthKey, String(year), String(monthNumber), now, now, String(year), String(monthNumber)]
      },
      {
        sql: `INSERT INTO sessions (id, month_key, session_date, platform, start_time, end_time,
            duration_seconds, gmv_cents, notes, source, created_at, updated_at)
          SELECT json_extract(value, '$.id'), ?, json_extract(value, '$.date'), json_extract(value, '$.platform'),
            json_extract(value, '$.start'), json_extract(value, '$.end'), json_extract(value, '$.seconds'),
            json_extract(value, '$.cents'), json_extract(value, '$.notes'), 'manual', ?, ?
          FROM json_each(?) WHERE ${eligible}
          ON CONFLICT(id) DO UPDATE SET session_date=excluded.session_date, platform=excluded.platform,
            start_time=excluded.start_time, end_time=excluded.end_time, duration_seconds=excluded.duration_seconds,
            gmv_cents=excluded.gmv_cents, notes=excluded.notes, updated_at=excluded.updated_at
          WHERE sessions.month_key = excluded.month_key AND (
            sessions.session_date IS NOT excluded.session_date OR sessions.platform IS NOT excluded.platform
            OR sessions.start_time IS NOT excluded.start_time OR sessions.end_time IS NOT excluded.end_time
            OR sessions.duration_seconds IS NOT excluded.duration_seconds OR sessions.gmv_cents IS NOT excluded.gmv_cents
            OR sessions.notes IS NOT excluded.notes
          )`,
        params: [monthKey, now, now, rows, monthKey, monthKey, rows]
      },
      {
        sql: `UPDATE months SET recorded_hours_seconds = CAST(? AS INTEGER), updated_at = ?
          WHERE month_key = ? AND recorded_hours_seconds IS NOT CAST(? AS INTEGER) AND ${eligible}`,
        params: [String(month.approvedPayrollSeconds), now, monthKey, String(month.approvedPayrollSeconds),
          monthKey, monthKey, rows]
      },
      {
        sql: `SELECT recorded_hours_seconds FROM months
          WHERE month_key = ? AND ${eligible}`,
        params: [monthKey, monthKey, monthKey, rows]
      },
      {
        sql: `SELECT id, session_date AS date, platform, start_time AS start, end_time AS end,
          duration_seconds AS seconds, gmv_cents AS cents, notes FROM sessions WHERE month_key = ? ORDER BY id`,
        params: [monthKey]
      }
    ]
  };
}

export async function syncDashboard(month, env, fetchImpl = fetch) {
  const accountId = env.ADRISHA_D1_ACCOUNT_ID;
  const token = env.ADRISHA_D1_API_TOKEN;
  if (!/^[a-f0-9]{32}$/i.test(accountId || '') || !token) {
    throw new Error('Set ADRISHA_D1_ACCOUNT_ID and ADRISHA_D1_API_TOKEN before enabling dashboard sync.');
  }
  const { expected, batch } = dashboardBatch(month);
  const response = await fetchImpl(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ batch }),
      signal: AbortSignal.timeout(30_000)
    }
  );
  const result = await response.json();
  if (!response.ok || !result.success || result.result?.length !== batch.length ||
      result.result.some(item => !item.success)) {
    throw new Error(`Cloudflare D1 rejected the sync (HTTP ${response.status}, codes ${(result.errors || []).map(error => error.code).join(', ') || 'unavailable'}).`);
  }
  const [hours] = result.result[3].results;
  const synced = result.result[4].results;
  expected.sort((first, second) => first.id.localeCompare(second.id));
  if (Number(hours?.recorded_hours_seconds) !== month.approvedPayrollSeconds ||
      synced.length !== expected.length || expected.some((row, index) =>
        Object.entries(row).some(([key, value]) => synced[index][key] !== value))) {
    throw new Error('The Cloudflare month is closed or has conflicting records, or the saved results did not match GitHub.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const manifest = JSON.parse(await readFile('data/manifest.json', 'utf8'));
  const active = manifest.months.find(month => month.period === manifest.defaultPeriod);
  if (!active || active.status !== 'open') throw new Error('No active open tracker month.');
  const month = JSON.parse(await readFile(`data/${active.path}`, 'utf8'));
  if (month.period !== active.period) throw new Error('The tracker month does not match the active period.');
  await syncDashboard(month, process.env);
  console.log(`Cloudflare dashboard verified for ${month.period}.`);
}
