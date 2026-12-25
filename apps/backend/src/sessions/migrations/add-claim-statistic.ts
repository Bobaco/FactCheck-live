import type { Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  await db.schema.alterTable('claims').addColumn('statistic', 'jsonb').execute();
}
