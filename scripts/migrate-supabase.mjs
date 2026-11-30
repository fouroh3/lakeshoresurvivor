import pg from 'pg';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';

const tables = ['seasons','participants','teams','entries','elimination_schedule','eliminations','audit_log','registration_rate_limits'];
const sourceUrl = process.env.SURVIVOR_LEGACY_DATABASE_URL;
const targetUrl = process.env.SURVIVOR_DATABASE_URL;
if (!sourceUrl || !targetUrl || !process.env.SURVIVOR_MIGRATE_ONCE || process.env.CONTEXT !== 'production') throw new Error('Migration requires explicit production opt-in and both URLs');
function validateUrl(value, name) {
 let parsed;
 try { parsed = new URL(value.trim()); } catch { throw new Error(name + ' is not a valid PostgreSQL URL'); }
 if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !parsed.hostname || !parsed.username || !parsed.password) throw new Error(name + ' must contain a complete PostgreSQL connection URI');
 return parsed;
}
const destination = validateUrl(targetUrl, 'SURVIVOR_DATABASE_URL');
const origin = validateUrl(sourceUrl, 'SURVIVOR_LEGACY_DATABASE_URL');
if (!destination.hostname.endsWith('.supabase.com') || origin.hostname === destination.hostname) throw new Error('Unexpected database hosts');
const source = new pg.Client({connectionString:sourceUrl.trim(), connectionTimeoutMillis:15000});
const target = new pg.Client({connectionString:targetUrl.trim(), connectionTimeoutMillis:15000});
try {
 await source.connect(); await target.connect();
 await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
 await target.query('BEGIN');
 await target.query('SELECT pg_advisory_xact_lock(7262026)');
 const existing = await target.query("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename = ANY($1)",[tables]);
 if(existing.rowCount === 0) {
  for(const file of ['0001_create_game.sql','0002_draw_method.sql']) await target.query(await readFile(new URL('../netlify/database/migrations/'+file,import.meta.url),'utf8'));
 } else if(existing.rowCount !== tables.length) throw new Error('Partial target schema; manual review required');
 for(const table of tables) {
  await target.query('ALTER TABLE public.'+table+' ENABLE ROW LEVEL SECURITY');
  await target.query('REVOKE ALL ON public.'+table+' FROM anon, authenticated');
  const old = (await source.query('SELECT * FROM public.'+table+' ORDER BY id')).rows;
  const current = (await target.query('SELECT * FROM public.'+table+' ORDER BY id')).rows;
  if(current.length && !isDeepStrictEqual(old,current)) throw new Error('Target already contains different data: '+table);
  if(!current.length) for(const row of old) {
   const keys = Object.keys(row);
   if(keys.some(k=>!/^[a-z_]+$/.test(k))) throw new Error('Unexpected column');
   await target.query('INSERT INTO public.'+table+' ('+keys.join(',')+') VALUES ('+keys.map((_,i)=>'$'+(i+1)).join(',')+')',Object.values(row));
  }
  const verified = (await target.query('SELECT * FROM public.'+table+' ORDER BY id')).rows;
  if(!isDeepStrictEqual(old,verified)) throw new Error('Verification failed: '+table);
  console.log('Verified '+table+': '+old.length+' rows');
 }
 await target.query('COMMIT'); await source.query('COMMIT');
 console.log('Migration verified and committed. Source unchanged.');
} catch {
 await target.query('ROLLBACK').catch(()=>{});
 console.error('Migration failed; target transaction rolled back. Review connectivity and schema securely.');
 process.exitCode=1;
} finally { await Promise.allSettled([source.end(),target.end()]); }
