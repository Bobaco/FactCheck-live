import type { Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  await db.schema.createTable('eurostat_cache')
    .addColumn('url', 'text', c => c.primaryKey())
    .addColumn('value', 'double precision')
    .addColumn('flags', 'text')
    .addColumn('updated_at', 'timestamptz', c => c.notNull())
    .addColumn('retrieved_at', 'timestamptz', c => c.notNull())
    .execute();
}
