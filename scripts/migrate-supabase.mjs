import pg from 'pg';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { getConnectionString } from '@netlify/database';

const tables = [
  'seasons',
  'participants',
  'teams',
  'entries',
  'elimination_schedule',
  'eliminations',
  'audit_log',
  'registration_rate_limits',
];

const targetUrl = process.env.SURVIVOR_DATABASE_URL;
if (!targetUrl || process.env.SURVIVOR_MIGRATE_ONCE !== 'true' || process.env.CONTEXT !== 'production') {
  throw new Error('Migration requires production context, explicit one-time opt-in, and a target URL.');
}

function validateUrl(value, name) {
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new Error(name + ' is not a valid PostgreSQL URL.');
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !parsed.hostname || !parsed.username || !parsed.password) {
    throw new Error(name + ' must contain a complete PostgreSQL connection URI.');
  }
  return parsed;
}

let sourceUrl;
try {
  sourceUrl = getConnectionString();
} catch {
  throw new Error('Netlify did not provide a production database connection for the migration.');
}

const destination = validateUrl(targetUrl, 'SURVIVOR_DATABASE_URL');
const origin = validateUrl(sourceUrl, 'Netlify production database');
if (!destination.hostname.endsWith('.supabase.com') || origin.hostname === destination.hostname) {
  throw new Error('Unexpected database hosts.');
}

const source = new pg.Client({ connectionString: sourceUrl.trim(), connectionTimeoutMillis: 15000 });
const target = new pg.Client({ connectionString: targetUrl.trim(), connectionTimeoutMillis: 15000 });

try {
  await source.connect();
  await target.connect();
  await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await target.query('BEGIN');
  await target.query('SELECT pg_advisory_xact_lock(7262026)');

  const existing = await target.query(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1)",
    [tables],
  );
  if (existing.rowCount === 0) {
    for (const file of ['0001_create_game.sql', '0002_draw_method.sql']) {
      const schema = await readFile(new URL('../netlify/database/migrations/' + file, import.meta.url), 'utf8');
      await target.query(schema);
    }
  } else if (existing.rowCount !== tables.length) {
    throw new Error('Partial Supabase schema; manual review required.');
  }

  const rowCounts = {};
  for (const table of tables) {
    await target.query('ALTER TABLE public.' + table + ' ENABLE ROW LEVEL SECURITY');
    await target.query('REVOKE ALL ON public.' + table + ' FROM anon, authenticated');

    const originalRows = (await source.query('SELECT * FROM public.' + table + ' ORDER BY id')).rows;
    const currentRows = (await target.query('SELECT * FROM public.' + table + ' ORDER BY id')).rows;
    if (currentRows.length && !isDeepStrictEqual(originalRows, currentRows)) {
      throw new Error('Supabase already contains different data in ' + table + '.');
    }

    if (!currentRows.length) {
      for (const row of originalRows) {
        const columns = Object.keys(row);
        if (columns.some((column) => !/^[a-z_]+$/.test(column))) {
          throw new Error('Unexpected column name in ' + table + '.');
        }
        const placeholders = columns.map((_, index) => '$' + (index + 1)).join(', ');
        await target.query(
          'INSERT INTO public.' + table + ' (' + columns.join(', ') + ') VALUES (' + placeholders + ')',
          Object.values(row),
        );
      }
    }

    const verifiedRows = (await target.query('SELECT * FROM public.' + table + ' ORDER BY id')).rows;
    if (!isDeepStrictEqual(originalRows, verifiedRows)) {
      throw new Error('Row-by-row verification failed for ' + table + '.');
    }
    rowCounts[table] = originalRows.length;
  }

  await target.query('COMMIT');
  await source.query('COMMIT');
  for (const [table, count] of Object.entries(rowCounts)) {
    console.log('Verified ' + table + ': ' + count + ' rows.');
  }
  console.log('Migration verified and committed; source transaction was read-only.');
} catch {
  await target.query('ROLLBACK').catch(() => {});
  await source.query('ROLLBACK').catch(() => {});
  console.error('Migration failed; target transaction rolled back. Review connectivity and schema without exposing credentials.');
  process.exitCode = 1;
} finally {
  await Promise.allSettled([source.end(), target.end()]);
}
