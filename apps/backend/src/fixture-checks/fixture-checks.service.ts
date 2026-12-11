import { Logger } from '@nestjs/common';
import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Kysely, PostgresDialect } from 'kysely';
import { Migrator } from 'kysely/migration';
import { Pool } from 'pg';
import { fromKysely, PgBoss } from 'pg-boss';
import { SAMPLE_RESULT, SAMPLE_TRANSCRIPT } from './fixture-check.js';
import type { FixtureCheck, FixtureResult } from './fixture-check.js';
import { up as createFixtureChecks } from './migrations/create-fixture-checks.js';

export const FIXTURE_QUEUE = 'verify-fixture-check';

interface FixtureDatabase {
  fixture_checks: {
    id: string;
    transcript: string;
    result: FixtureResult | null;
  };
}

export class FixtureChecksService implements OnModuleInit, OnModuleDestroy {
  private readonly db: Kysely<FixtureDatabase>;
  private readonly boss: PgBoss;

  constructor(connectionString: string) {
    this.db = new Kysely({
      dialect: new PostgresDialect({ pool: new Pool({ connectionString }) }),
    });
    this.boss = new PgBoss({ connectionString });
    const logger = new Logger(FixtureChecksService.name);
    this.boss.on('error', (error: Error) => {
      logger.error(`Fixture queue error (${error.name})`);
    });
  }

  async onModuleInit(): Promise<void> {
    try {
      const { error } = await new Migrator({
        db: this.db,
        provider: {
          getMigrations: () => Promise.resolve({
            '001_create_fixture_checks': { up: createFixtureChecks },
          }),
        },
      }).migrateToLatest();
      if (error) throw error;

      await this.boss.start();
      await this.boss.createQueue(FIXTURE_QUEUE, {
        retryLimit: 2,
        retryDelay: 2,
        expireInSeconds: 30,
      });
      await this.boss.work(FIXTURE_QUEUE, { localConcurrency: 2 }, async (jobs) => {
        for (const job of jobs) {
          await this.db.updateTable('fixture_checks')
            .set({ result: SAMPLE_RESULT })
            .where('id', '=', job.id)
            .where('result', 'is', null)
            .execute();
        }
      });
    } catch (error) {
      await this.onModuleDestroy();
      throw error;
    }
  }

  async onModuleDestroy(): Promise<void> {
    try {
      await this.boss.stop();
    } finally {
      await this.db.destroy();
    }
  }

  async submit(id: string): Promise<FixtureCheck | null> {
    await this.db.transaction().execute(async (trx) => {
      const inserted = await trx.insertInto('fixture_checks')
        .values({ id, transcript: SAMPLE_TRANSCRIPT, result: null })
        .onConflict((conflict) => conflict.column('id').doNothing())
        .returning('id')
        .executeTakeFirst();

      if (inserted) {
        const jobId = await this.boss.send(FIXTURE_QUEUE, null, { id, db: fromKysely(trx) });
        if (!jobId) throw new Error('Fixture check could not be queued');
      }
    });

    return this.get(id);
  }

  async get(id: string): Promise<FixtureCheck | null> {
    const check = await this.db.selectFrom('fixture_checks')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!check) return null;

    if (check.result) return { ...check, mode: 'fixture', status: 'completed' };

    const [job] = await this.boss.findJobs(FIXTURE_QUEUE, { id });
    const status = !job || job.state === 'failed' || job.state === 'cancelled'
      ? 'failed'
      : 'pending';
    return { ...check, mode: 'fixture', status };
  }
}
