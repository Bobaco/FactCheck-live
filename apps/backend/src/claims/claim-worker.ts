import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { fromKysely } from 'pg-boss';
import type { PgBoss } from 'pg-boss';
import type { Database } from '../sessions/session-store.js';
import { PermanentExtractionError, validateClaims } from './extract-claims.js';
import type { ExtractClaims } from './extract-claims.js';

export const EXTRACTION_QUEUE = 'extract-claims';
export const VERIFICATION_QUEUE = 'verify-claims';

export async function startClaimWorker(db: Kysely<Database>, boss: PgBoss, extract: ExtractClaims) {
  await boss.createQueue(VERIFICATION_QUEUE, { retryLimit: 2, retryDelay: 2 });
  await boss.work(EXTRACTION_QUEUE, { pollingIntervalSeconds: 1, perJobResults: true }, async ([job]) => {
    const { id, data, signal } = job;
    if (!data || typeof data !== 'object' || !('segmentId' in data) || data.segmentId !== id) {
      return [{ id, status: 'deadletter', output: { reason: 'invalid_job' } }];
    }
    try {
      await processSegment(db, boss, extract, id, signal);
      return [{ id, status: 'completed' }];
    } catch (error) {
      // pg-boss retains outputs. Only expose controlled reasons, never provider payloads or SQL.
      const permanent = error instanceof PermanentExtractionError;
      const reason = permanent ? error.message : signal.aborted ? 'aborted' : 'processing_failed';
      Logger.error({ segmentId: id, reason }, 'ClaimExtraction');
      return [{ id, status: permanent ? 'deadletter' : 'failed', output: { reason } }];
    }
  });
}

async function processSegment(db: Kysely<Database>, boss: PgBoss, extract: ExtractClaims,
                              id: string, signal: AbortSignal) {
  const target = await db.selectFrom('transcript_segments')
    .select(['session_id', 'stream_id', 'sequence'])
    .where('id', '=', id).where('extraction_enabled', '=', true)
    .where('extracted_at', 'is', null).executeTakeFirst();
  if (!target) return;

  // Reconstruct the same window on retries, even after later speech or Stop.
  const segments = await db.selectFrom('transcript_segments').select(['id', 'text'])
    .where('session_id', '=', target.session_id).where('stream_id', '=', target.stream_id)
    .where('sequence', '>=', target.sequence - 2).where('sequence', '<=', target.sequence)
    .where('extraction_enabled', '=', true).orderBy('sequence').execute();
  if (segments.at(-1)?.id !== id) return;
  signal.throwIfAborted();
  const output = await extract(segments.map(segment => segment.text), signal);
  const claims = validateClaims(segments, output, reason =>
    Logger.warn({ segmentId: id, reason }, 'ClaimExtraction'));
  signal.throwIfAborted();

  await db.transaction().execute(async trx => {
    // Mark empty results too. Only one delivery may publish a segment's claims.
    const updated = await trx.updateTable('transcript_segments').set({ extracted_at: sql`now()` })
      .where('id', '=', id).where('extracted_at', 'is', null).executeTakeFirst();
    if (!updated.numUpdatedRows) return;
    for (const claim of claims) {
      const claimId = randomUUID();
      await trx.insertInto('claims').values({ ...claim, id: claimId, segment_id: id }).execute();
      const job = await boss.send(VERIFICATION_QUEUE, { claimId }, { id: claimId, db: fromKysely(trx) });
      if (!job) throw new Error('Verification job could not be queued');
    }
    signal.throwIfAborted();
  });
}
