import type { Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  await db.schema.alterTable('recording_sessions')
    .addColumn('interrupted_at', 'timestamptz').execute();
}
