import { randomUUID } from 'node:crypto';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Kysely, PostgresDialect, sql } from 'kysely';
import type { PostgresCursor, PostgresPool, PostgresPoolClient, PostgresQueryResult } from 'kysely';
import { Migrator } from 'kysely/migration';
import { Pool } from 'pg';
import { fromKysely, PgBoss } from 'pg-boss';
import type { FinalPhrase } from '../audio/azure-speech.js';
import { EXTRACTION_QUEUE, VERIFICATION_QUEUE, startClaimWorker } from '../claims/claim-worker.js';
import type { ClaimSpan, ExtractClaims } from '../claims/extract-claims.js';
import { startVerificationWorker } from '../claims/verification-worker.js';
import type { Assessment } from '../claims/verify-claim.js';
import { EurostatCache } from '../evidence/eurostat-cache.js';
import type { SessionResults } from './session-results.js';
import { up as addClaimStatistic } from './migrations/add-claim-statistic.js';
import { up as createClaimVerifications } from './migrations/create-claim-verifications.js';
import { up as createClaims } from './migrations/create-claims.js';
import { up as createEurostatCache } from './migrations/create-eurostat-cache.js';
import { up } from './migrations/create-sessions.js';
import { up as markInterruptions } from './migrations/mark-interruptions.js';

export interface Database {
  eurostat_cache: {
    url: string;
    value: number | null;
    flags: string | null;
    updated_at: Date;
    retrieved_at: Date;
  };
  claims: ClaimSpan & { id: string; segment_id: string };
  claim_verifications: {
    claim_id: string;
    status: 'completed' | 'failed';
    verdict: Assessment['verdict'] | null;
    reason: Assessment['reason'] | 'verification_failed';
    evidence: Assessment['evidence'];
    checked_at: Date;
  };
  recording_sessions: {
    id: string;
    owner_id: string;
    stopped_at: Date | null;
    interrupted_at: Date | null;
  };
  transcript_segments: {
    id: string;
    session_id: string;
    sequence: number;
    stream_id: string;
    offset_ticks: string;
    duration_ticks: string;
    text: string;
    extraction_enabled: boolean;
    extracted_at: Date | null;
  };
}

export interface Recording {
  sessionId: string;
  owner: string;
  streamId: string;
}

// pg rejects a read timeout while the query can still be active on the wire.
export function sessionDialect(pool: PostgresPool) {
  return new PostgresDialect({ pool: {
    options: pool.options, Client: pool.Client, end: () => pool.end(),
    async connect() {
      const client: PostgresPoolClient = await pool.connect();
      let discard = false;
      function query<R>(sql: string, params: readonly unknown[]): Promise<PostgresQueryResult<R>>;
      function query<R>(cursor: PostgresCursor<R>): PostgresCursor<R>;
      function query<R>(input: string | PostgresCursor<R>, params: readonly unknown[] = []) {
        if (discard) throw new Error('Session connection timed out');
        if (typeof input !== 'string') return client.query(input);
        return client.query<R>(input, params).catch(error => {
          discard = error instanceof Error && error.message === 'Query read timeout';
          throw error;
        });
      }
      return { query, processID: client.processID, release: destroy => client.release(discard || destroy) };
    },
  } });
}

export class SessionStore implements OnModuleInit, OnModuleDestroy {
  private readonly db: Kysely<Database>;
  private readonly boss: PgBoss;
  private readonly logger = new Logger(SessionStore.name);
  private ready?: Promise<boolean>;
  private workerStartup?: Promise<void>;

  constructor(connectionString: string, private readonly extract?: ExtractClaims, private readonly eurostatRequest = fetch) {
    const config = { connectionString, connectionTimeoutMillis: 3_000 };
    const pool = new Pool({ ...config, statement_timeout: 5_000, query_timeout: 6_000 });
    // A transaction timeout can terminate a checked-out client before it returns to the pool.
    const connectionLost = () => this.logger.error('Session database connection lost');
    pool.on('acquire', client => client.on('error', connectionLost));
    pool.on('release', (_, client) => client.off('error', connectionLost));
    pool.on('error', connectionLost);
    this.db = new Kysely({ dialect: sessionDialect(pool) });
    this.boss = new PgBoss(config);
    this.boss.on('error', () => this.logger.error('Claim queue error'));
  }

  onModuleInit(): void {
    // Keep /health available even if PostgreSQL is down.
    this.ready = this.initialize().catch(() => {
      this.logger.error('Session startup failed. Check DATABASE_URL and restart the backend.');
      return false;
    });
  }

  private async initialize() {
    const { error } = await new Migrator({
      db: this.db,
      migrationTableName: 'session_migrations',
      migrationLockTableName: 'session_migration_lock',
      provider: { getMigrations: async () => ({
        '001_create_sessions': { up },
        '002_mark_interruptions': { up: markInterruptions },
        '003_create_claims': { up: createClaims },
        '004_add_claim_statistic': { up: addClaimStatistic },
        '005_create_eurostat_cache': { up: createEurostatCache },
        '006_create_claim_verifications': { up: createClaimVerifications },
      }) },
    }).migrateToLatest();
    if (error) throw error;
    await this.boss.start();
    await this.boss.createQueue(EXTRACTION_QUEUE, { retryLimit: 2, retryDelay: 2 });
    // Recording needs durable enqueueing. The consumer can catch up after restart.
    if (this.extract) {
      this.workerStartup = startClaimWorker(this.db, this.boss, this.extract)
        .then(() => startVerificationWorker(this.db, this.boss, new EurostatCache(this.db, this.eurostatRequest)))
        .catch(() => this.logger.error('Claim worker startup failed. Pending jobs remain queued. Restart the backend.'));
    }
    return true;
  }

  async onModuleDestroy() {
    await this.ready;
    await this.workerStartup;
    try {
      await this.boss.stop();
    } finally {
      await this.db.destroy();
    }
  }

  private async requireReady() {
    if (!await this.ready) throw new ServiceUnavailableException('Session storage unavailable');
  }

  async start(owner: string) {
    await this.requireReady();
    const id = randomUUID();
    await this.db.insertInto('recording_sessions')
      .values({ id, owner_id: owner, stopped_at: null, interrupted_at: null }).execute();
    return id;
  }

  async results(owner: string, id: string): Promise<SessionResults | undefined> {
    await this.requireReady();
    // Read both stages in one snapshot. Otherwise Stop could observe extraction
    // finishing between reads and miss the newly queued checks.
    const rows = await this.db.selectFrom('recording_sessions as s')
      .leftJoin('transcript_segments as t', 't.session_id', 's.id')
      .leftJoin('claims as c', 'c.segment_id', 't.id')
      .leftJoin('claim_verifications as v', 'v.claim_id', 'c.id')
      .where('s.id', '=', id).where('s.owner_id', '=', owner)
      .select([
        't.extraction_enabled', 't.extracted_at', 'c.id', 'c.quote', 'c.statistic',
        'v.status', 'v.verdict', 'v.reason', 'v.evidence',
        sql<number | null>`abs((c.statistic->>'value')::numeric - (v.evidence->>'value')::numeric)::float8`.as('difference'),
        sql<boolean>`case
          when c.id is not null and v.status is distinct from 'completed' then exists (
            select 1 from pgboss.job where name = ${VERIFICATION_QUEUE} and id = c.id
              and state in ('created', 'retry', 'active'))
          when t.extraction_enabled and t.extracted_at is null then exists (
            select 1 from pgboss.job where name = ${EXTRACTION_QUEUE} and id = t.id
              and state in ('created', 'retry', 'active'))
          else false end`.as('pending'),
      ])
      .orderBy('t.sequence').orderBy('c.start_offset').orderBy('c.id').execute();
    if (!rows.length) return;

    const claims: SessionResults['claims'] = [];
    let pendingExtractions = 0;
    let failedExtractions = 0;
    let disabledSegments = 0;
    for (const row of rows) {
      if (row.extraction_enabled === false) disabledSegments++;
      else if (row.extraction_enabled && !row.extracted_at) {
        if (row.pending) pendingExtractions++;
        else failedExtractions++;
      }
      const { id, quote, statistic, evidence, verdict, difference } = row;
      if (!id || quote === null) continue;
      const status = row.pending ? 'pending' : row.status ?? 'failed';
      claims.push({
        id, quote, status, verdict, difference,
        reason: row.pending ? null : row.reason ?? 'verification_failed',
        statistic: statistic && {
          indicator: statistic.indicator, period: statistic.period, year: statistic.year,
          country: statistic.country, value: statistic.value, unit: statistic.unit,
          approximate: Boolean(statistic.approximate), normalizedYear: Boolean(statistic.normalizedYear),
        },
        evidence: evidence && {
          publisher: evidence.publisher, url: evidence.url, country: evidence.dimensions.geo,
          value: evidence.value, flags: evidence.flags,
        },
      });
    }
    return {
      hasPendingWork: pendingExtractions > 0 || claims.some(claim => claim.status === 'pending'),
      pendingExtractions, failedExtractions, disabledSegments, claims,
    };
  }

  async stop(owner: string, id: string) {
    await this.requireReady();
    const result = await this.db.updateTable('recording_sessions')
      .set({ stopped_at: sql`coalesce(stopped_at, now())`, interrupted_at: null })
      .where('id', '=', id).where('owner_id', '=', owner).executeTakeFirst();
    return result.numUpdatedRows === 1n;
  }

  async openStream(owner: string, sessionId: string): Promise<Recording | undefined> {
    await this.requireReady();
    const session = await this.db.selectFrom('recording_sessions').select('id')
      .where('id', '=', sessionId).where('owner_id', '=', owner)
      .where('stopped_at', 'is', null).executeTakeFirst();
    // Offsets start at zero on each new Azure connection.
    if (session) return { owner, sessionId, streamId: randomUUID() };
  }

  async setInterrupted({ owner, sessionId }: Recording, interrupted: boolean) {
    await this.db.updateTable('recording_sessions').set({ interrupted_at: interrupted ? sql`now()` : null })
      .where('id', '=', sessionId).where('owner_id', '=', owner)
      .where('stopped_at', 'is', null).execute();
  }

  async append({ owner, sessionId, streamId }: Recording, phrase: FinalPhrase, signal: AbortSignal) {
    return this.db.transaction().execute(async trx => {
      signal.throwIfAborted();
      // PostgreSQL 17 bounds the whole transaction, including locks and enqueue.
      await sql`set local transaction_timeout = '3500ms'`.execute(trx);
      // Serialize sequence assignment and Stop, including across backend instances.
      await trx.selectFrom('recording_sessions').select('id')
        .where('id', '=', sessionId).where('owner_id', '=', owner)
        .where('stopped_at', 'is', null).forUpdate().executeTakeFirstOrThrow();

      signal.throwIfAborted();
      const offset = String(phrase.offsetTicks);
      const duration = String(phrase.durationTicks);
      const existing = await trx.selectFrom('transcript_segments')
        .select(['duration_ticks', 'text']).where('stream_id', '=', streamId)
        .where('offset_ticks', '=', offset).executeTakeFirst();
      if (existing) {
        if (existing.duration_ticks !== duration || existing.text !== phrase.text) {
          throw new Error('Conflicting final phrase');
        }
        return false;
      }

      const previous = await trx.selectFrom('transcript_segments').select('sequence')
        .where('session_id', '=', sessionId).orderBy('sequence', 'desc').limit(1).executeTakeFirst();
      const id = randomUUID();
      await trx.insertInto('transcript_segments').values({
        id, session_id: sessionId, stream_id: streamId, sequence: (previous?.sequence ?? 0) + 1,
        offset_ticks: offset, duration_ticks: duration, text: phrase.text,
        extraction_enabled: Boolean(this.extract), extracted_at: null,
      }).execute();
      const job = await this.boss.send(EXTRACTION_QUEUE, { segmentId: id }, { id, db: fromKysely(trx) });
      signal.throwIfAborted();
      if (!job) throw new Error('Claim extraction could not be queued');
      return true;
    });
  }
}
