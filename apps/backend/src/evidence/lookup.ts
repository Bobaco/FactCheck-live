import { Kysely } from 'kysely';
import { Pool } from 'pg';
import { indicators } from '../claims/statistics.js';
import { sessionDialect } from '../sessions/session-store.js';
import type { Database } from '../sessions/session-store.js';
import { EurostatCache } from './eurostat-cache.js';

async function main() {
  const [id, year] = process.argv.slice(2);
  const definition = indicators.find(entry => entry.indicator === id);
  if (!definition || process.argv.length !== 4 || !/^(19|20)\d{2}$/u.test(year)) {
    throw new Error('Usage: npm run eurostat -- <' + indicators.map(i => i.indicator).join('|') + '> <year>');
  }
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('Configure DATABASE_URL and start the backend to run migrations first.');
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 3_000, statement_timeout: 5_000, query_timeout: 6_000 });
  const db = new Kysely<Database>({ dialect: sessionDialect(pool) });
  try {
    const lookup = { ...definition, country: 'BG', year: Number(year) } as const;
    const observation = await new EurostatCache(db).get(lookup, AbortSignal.timeout(15_000));
    console.log(JSON.stringify(observation, null, 2));
  } catch {
    throw new Error('Eurostat lookup failed. Check connectivity, database configuration and migrations.');
  } finally {
    await db.destroy();
  }
}

if (import.meta.main) await main();
