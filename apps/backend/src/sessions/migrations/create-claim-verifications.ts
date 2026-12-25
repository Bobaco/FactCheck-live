import { sql } from 'kysely';
import type { Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  await db.schema.createTable('claim_verifications')
    .addColumn('claim_id', 'uuid', c => c.primaryKey().references('claims.id').onDelete('cascade'))
    .addColumn('status', 'text', c => c.notNull())
    .addColumn('verdict', 'text')
    .addColumn('reason', 'text', c => c.notNull())
    .addColumn('evidence', 'jsonb')
    .addColumn('checked_at', 'timestamptz', c => c.notNull())
    .addCheckConstraint('verification_outcome', sql`
      (status = 'failed' and verdict is null and evidence is null) or
      (status = 'completed' and verdict is not null and (
        verdict = 'INSUFFICIENT_EVIDENCE' or
        (verdict in ('SUPPORTED', 'REFUTED') and evidence is not null)
      ))`)
    .execute();
}
