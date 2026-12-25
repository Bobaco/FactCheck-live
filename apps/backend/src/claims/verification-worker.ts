import { Logger } from '@nestjs/common';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { PgBoss } from 'pg-boss';
import type { EurostatCache } from '../evidence/eurostat-cache.js';
import type { Database } from '../sessions/session-store.js';
import { VERIFICATION_QUEUE } from './claim-worker.js';
import { verifyClaim } from './verify-claim.js';

export async function startVerificationWorker(db: Kysely<Database>, boss: PgBoss, cache: EurostatCache) {
  await boss.work(VERIFICATION_QUEUE, {
    localConcurrency: 2, pollingIntervalSeconds: 1, includeMetadata: true,
  }, async ([{ id, data, signal, retryCount, retryLimit }]) => {
    if (!data || typeof data !== 'object' || !('claimId' in data) || data.claimId !== id) {
      throw new Error('Invalid verification job');
    }
    try {
      const claim = await db.selectFrom('claims as c')
        .leftJoin('claim_verifications as v', 'v.claim_id', 'c.id')
        .select(['c.quote', 'c.route', 'c.statistic', 'v.status'])
        .where('c.id', '=', id).executeTakeFirst();
      if (!claim || claim.status === 'completed') return;

      signal.throwIfAborted();
      const assessment = await verifyClaim(claim, cache, signal);
      signal.throwIfAborted();
      // A retry can recover a failure, but must never replace a completed snapshot.
      const result = { ...assessment, status: 'completed', checked_at: sql<Date>`now()` } as const;
      await db.insertInto('claim_verifications').values({ claim_id: id, ...result })
        .onConflict(c => c.column('claim_id').doUpdateSet(result)
          .where('claim_verifications.status', '=', 'failed')).execute();
    } catch {
      Logger.error(`Verification failed for claim ${id}`, 'ClaimVerification');
      if (!signal.aborted && retryCount >= retryLimit) {
        await db.insertInto('claim_verifications').values({
          claim_id: id, status: 'failed', verdict: null, reason: 'verification_failed',
          evidence: null, checked_at: sql`now()`,
        }).onConflict(c => c.column('claim_id').doNothing()).execute()
          .catch(() => Logger.error(`Could not record failure for claim ${id}`, 'ClaimVerification'));
      }
      // pg-boss retains the error. Keep provider responses and SQL details out of it.
      throw new Error('Claim verification failed');
    }
  });
}
