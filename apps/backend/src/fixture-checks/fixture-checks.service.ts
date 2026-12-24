import { HttpException, HttpStatus, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { Pool } from 'pg';
import { fromKysely, PgBoss } from 'pg-boss';
import { SAMPLE_RESULT, SAMPLE_TRANSCRIPT } from './fixture-check.js';
import type { FixtureCheck, FixtureResult } from './fixture-check.js';
import { up as createFixtureChecks } from './migrations/create-fixture-checks.js';

export const FIXTURE_QUEUE = 'verify-fixture-check';
const MAX_FIXTURE_CHECKS = 100;
const CONNECTION_TIMEOUT_MS = 5_000;

interface FixtureDatabase {
  fixture_checks: {
    id: string;
    transcript: string;
    result: FixtureResult | null;
  };
}

export class FixtureChecksService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(FixtureChecksService.name);
  private readonly db: Kysely<FixtureDatabase>;
  private readonly boss: PgBoss;
  private initialization?: Promise<void>;
  private closing?: Promise<void>;
  private ready = false;

  constructor(connectionString: string) {
    this.db = new Kysely({
      dialect: new PostgresDialect({
        pool: new Pool({ connectionString, connectionTimeoutMillis: CONNECTION_TIMEOUT_MS }),
      }),
    });
    this.boss = new PgBoss({ connectionString, connectionTimeoutMillis: CONNECTION_TIMEOUT_MS });
    this.boss.on('error', (error: Error) => {
      this.logger.error(`Fixture queue error (${error.name})`);
    });
  }

  onModuleInit(): void {
    this.initialization = this.initialize();
  }

  async onModuleDestroy(): Promise<void> {
    await this.initialization;
    this.ready = false;
    await this.closeConnections();
  }

  private async initialize(): Promise<void> {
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
      this.ready = true;
    } catch (error) {
      this.logger.error(`Fixture startup failed (${error instanceof Error ? error.name : 'unknown error'})`);
      try {
        await this.closeConnections();
      } catch (closeError) {
        this.logger.error(`Fixture shutdown failed (${closeError instanceof Error ? closeError.name : 'unknown error'})`);
      }
    }
  }

  private closeConnections(): Promise<void> {
    this.closing ??= this.stopQueueAndDatabase();
    return this.closing;
  }

  private async stopQueueAndDatabase(): Promise<void> {
    try {
      await this.boss.stop();
    } finally {
      await this.db.destroy();
    }
  }

  async submit(id: string) {
    this.requireReady();
    const created = await this.db.transaction().execute(async (trx) => {
      // Share the admission lock across backend processes using this database.
      await sql`select pg_advisory_xact_lock(hashtext('factcheck.fixture_checks.admission'))`.execute(trx);
      const existing = await trx.selectFrom('fixture_checks').select('id')
        .where('id', '=', id).executeTakeFirst();
      if (existing) return false;

      const capacityReached = await trx.selectFrom('fixture_checks').select('id')
        .offset(MAX_FIXTURE_CHECKS - 1).limit(1).executeTakeFirst();
      if (capacityReached) {
        throw new HttpException('Fixture check storage limit reached', HttpStatus.TOO_MANY_REQUESTS);
      }

      await trx.insertInto('fixture_checks')
        .values({ id, transcript: SAMPLE_TRANSCRIPT, result: null })
        .execute();

      const jobId = await this.boss.send(FIXTURE_QUEUE, null, { id, db: fromKysely(trx) });
      if (!jobId) throw new Error('Fixture check could not be queued');
      return true;
    });

    return { check: await this.get(id), created };
  }

  async get(id: string): Promise<FixtureCheck | null> {
    this.requireReady();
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

  private requireReady(): void {
    if (!this.ready) throw new ServiceUnavailableException('Fixture checks are unavailable');
  }
}
