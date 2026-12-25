import { PgBoss } from 'pg-boss';
import { EXTRACTION_QUEUE } from './claim-worker.js';

// One operator-selected segment per invocation. Restarts must not reset the API budget.
export async function retryExtraction(boss: PgBoss, id: string): Promise<boolean> {
  const { rows } = await boss.getDb().executeSql(
    'select 1 from transcript_segments where id = $1 and extraction_enabled and extracted_at is null', [id],
  );
  if (!rows.length) return false;
  if ((await boss.retry(EXTRACTION_QUEUE, id)).affected) return true;

  // A failed job may have aged out. Reuse its ID so an existing job wins any race.
  return Boolean(await boss.send(EXTRACTION_QUEUE, { segmentId: id }, { id, retryLimit: 0 }));
}

async function main() {
  const connectionString = process.env.DATABASE_URL;
  const id = process.argv[2]?.toLowerCase();
  if (!connectionString || process.env.CLAIM_EXTRACTION_ENABLED !== 'true') {
    throw new Error('Enable extraction and configure DATABASE_URL first.');
  }
  if (process.argv.length !== 3 || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) {
    throw new Error('Usage: npm run retry:extraction -- <segment-uuid>');
  }
  const boss = new PgBoss({
    connectionString, connectionTimeoutMillis: 3_000, migrate: false, schedule: false, supervise: false,
  });
  boss.on('error', () => console.error('Extraction queue error'));
  try {
    await boss.start();
    console.log(await retryExtraction(boss, id) ? 'Queued one extraction attempt.' : 'No eligible failed extraction.');
  } catch {
    throw new Error('Could not retry extraction. Check the database and queue.');
  } finally {
    await boss.stop();
  }
}

if (import.meta.main) await main();
