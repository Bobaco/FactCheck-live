import { Kysely } from 'kysely';
import { Pool } from 'pg';
import { indicators } from '../claims/statistics.js';
import { sessionDialect } from '../sessions/session-store.js';
import type { Database } from '../sessions/session-store.js';
import { EurostatCache } from './eurostat-cache.js';

class LookupError extends Error {}

export async function lookup(args: string[], connectionString: string | undefined) {
  const [id, year] = args;
  const definition = indicators.find(entry => entry.indicator === id);
  if (!definition || args.length !== 2 || !/^(19|20)\d{2}$/u.test(year)) {
    throw new LookupError('Usage: npm run eurostat -- <' + indicators.map(i => i.indicator).join('|') + '> <year>');
  }
  if (!connectionString) {
    throw new LookupError('Set DATABASE_URL for this lookup. To run migrations, start the non-production ' +
      'backend with the same DATABASE_URL and a valid AUDIO_STREAM_TOKEN.');
  }
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 3_000, statement_timeout: 5_000, query_timeout: 6_000 });
  const db = new Kysely<Database>({ dialect: sessionDialect(pool) });
  try {
    const series = { ...definition, country: 'BG', year: Number(year) } as const;
    return await new EurostatCache(db).get(series, AbortSignal.timeout(15_000));
  } catch (cause) {
    throw new LookupError('Eurostat lookup failed. Check connectivity, database configuration and migrations.', { cause });
  } finally {
    await db.destroy();
  }
}

if (import.meta.main) {
  try {
    const observation = await lookup(process.argv.slice(2), process.env.DATABASE_URL);
    console.log(JSON.stringify(observation, null, 2));
  } catch (error) {
    // Keep driver errors available to a debugger without printing connection details.
    console.error(error instanceof LookupError ? error.message : 'Eurostat lookup failed.');
    process.exitCode = 1;
  }
}
