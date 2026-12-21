import { sql } from 'kysely';
import type { Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.createTable('recording_sessions')
    .addColumn('id', 'uuid', c => c.primaryKey())
    .addColumn('owner_id', 'text', c => c.notNull())
    .addColumn('started_at', 'timestamptz', c => c.notNull().defaultTo(sql`now()`))
    .addColumn('stopped_at', 'timestamptz')
    .execute();

  await db.schema.createTable('transcript_segments')
    .addColumn('id', 'uuid', c => c.primaryKey())
    .addColumn('session_id', 'uuid', c => c.notNull().references('recording_sessions.id'))
    .addColumn('sequence', 'integer', c => c.notNull())
    .addColumn('stream_id', 'uuid', c => c.notNull())
    .addColumn('offset_ticks', 'bigint', c => c.notNull())
    .addColumn('duration_ticks', 'bigint', c => c.notNull())
    .addColumn('text', 'text', c => c.notNull())
    .addUniqueConstraint('session_sequence', ['session_id', 'sequence'])
    .addUniqueConstraint('stream_offset', ['stream_id', 'offset_ticks'])
    .addCheckConstraint('valid_position', sql`sequence > 0 and offset_ticks >= 0 and duration_ticks > 0`)
    .execute();
}
