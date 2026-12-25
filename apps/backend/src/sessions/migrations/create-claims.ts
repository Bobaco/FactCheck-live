import type { Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  await db.schema.alterTable('transcript_segments')
    .addColumn('extraction_enabled', 'boolean', c => c.notNull().defaultTo(false))
    .addColumn('extracted_at', 'timestamptz')
    .execute();
  await db.schema.createTable('claims')
    .addColumn('id', 'uuid', c => c.primaryKey())
    .addColumn('segment_id', 'uuid', c => c.notNull().references('transcript_segments.id'))
    .addColumn('start_segment_id', 'uuid', c => c.notNull().references('transcript_segments.id'))
    .addColumn('start_offset', 'integer', c => c.notNull())
    .addColumn('end_offset', 'integer', c => c.notNull())
    .addColumn('quote', 'text', c => c.notNull())
    .addColumn('route', 'text', c => c.notNull())
    .addUniqueConstraint('claim_span', ['segment_id', 'start_segment_id', 'start_offset', 'end_offset'])
    .execute();
}
