import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { fromKysely } from 'pg-boss';
import type { PgBoss } from 'pg-boss';
import type { Database } from '../sessions/session-store.js';
import { validateClaims } from './extract-claims.js';
import type { ExtractClaims } from './extract-claims.js';

export const EXTRACTION_QUEUE = 'extract-claims';
export const VERIFICATION_QUEUE = 'verify-claims';

export async function startClaimWorker(db: Kysely<Database>, boss: PgBoss, extract: ExtractClaims) {
  await boss.createQueue(VERIFICATION_QUEUE, { retryLimit: 2, retryDelay: 2 });
  await boss.work<unknown>(EXTRACTION_QUEUE, { pollingIntervalSeconds: 1 }, async jobs => {
    for (const { id, data, signal } of jobs) {
      if (!data || typeof data !== 'object' || !('segmentId' in data) || data.segmentId !== id) {
        throw new Error('Invalid extraction job');
      }
      try {
        await processSegment(db, boss, extract, id, signal);
      } catch {
        // pg-boss retains failure details. Never copy provider payloads or SQL errors into jobs.
        Logger.error(`Extraction failed for segment ${id}`, 'ClaimExtraction');
        throw new Error('Claim extraction failed');
      }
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
  const claims = validateClaims(segments, output);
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
