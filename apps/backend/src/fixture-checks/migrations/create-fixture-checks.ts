import type { Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('fixture_checks')
    .addColumn('id', 'uuid', (column) => column.primaryKey())
    .addColumn('transcript', 'text', (column) => column.notNull())
    .addColumn('result', 'jsonb')
    .execute();
}
