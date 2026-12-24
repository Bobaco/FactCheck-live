import { randomUUID } from 'node:crypto';
import { escapeIdentifier, Pool } from 'pg';
import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { EXTRACTION_QUEUE, VERIFICATION_QUEUE } from '../src/claims/claim-worker.js';
import type { ExtractClaims } from '../src/claims/extract-claims.js';
import { SessionStore } from '../src/sessions/session-store.js';
import type { Recording } from '../src/sessions/session-store.js';

const serverUrl = process.env.FIXTURE_TEST_DATABASE_URL;

describe.skipIf(!serverUrl)('queued claim extraction', () => {
  const name = 'claims_test_' + randomUUID().replaceAll('-', '');
  const owner = randomUUID();
  const signal = new AbortController().signal;
  const wait = { timeout: 12_000, interval: 100 };
  let admin: Pool;
  let db: Pool;
  let queue: PgBoss;
  let store: SessionStore;
  let connectionString: string;
  let created = false;

  beforeAll(async () => {
    if (!serverUrl) throw new Error('Missing test database');
    admin = new Pool({ connectionString: serverUrl });
    await admin.query(`create database ${escapeIdentifier(name)}`);
    created = true;
    const url = new URL(serverUrl);
    url.pathname = '/' + name;
    connectionString = url.href;
    db = new Pool({ connectionString });
    queue = new PgBoss({ connectionString });
    await queue.start();
  }, 15_000);

  afterAll(async () => {
    try {
      await store?.onModuleDestroy();
      await queue?.stop();
      await db?.end();
      if (created) await admin.query(`drop database ${escapeIdentifier(name)}`);
    } finally {
      await admin?.end();
    }
  }, 20_000);

  async function restart(extract?: ExtractClaims) {
    await store?.onModuleDestroy();
    store = new SessionStore(connectionString, extract);
    store.onModuleInit();
  }

  async function open(id?: string) {
    const recording = await store.openStream(owner, id ?? await store.start(owner));
    if (!recording) throw new Error('Missing test stream');
    return recording;
  }

  async function append(recording: Recording, text: string, offsetTicks = 0): Promise<string> {
    await store.append(recording, { kind: 'final', text, offsetTicks, durationTicks: 10 }, signal);
    const result = await db.query('select id from transcript_segments where stream_id = $1 and offset_ticks = $2',
      [recording.streamId, offsetTicks]);
    return result.rows[0].id;
  }

  async function state(id: string) {
    return (await queue.findJobs(EXTRACTION_QUEUE, { id }))[0]?.state;
  }

  test('excludes old recordings and gaps, then extracts split claims after Stop exactly once', async () => {
    await restart();
    const old = await open();
    const privateId = await append(old, 'Преди включването.');
    const first = 'Безработицата в България.';
    const second = 'Не е 15%.';
    const quote = first + ' ' + second;
    const extract = vi.fn<ExtractClaims>(async context => ({
      claims: context.at(-1) === second ? [{ quote, route: 'statistics' }] : [],
    }));
    await restart(extract);
    const beforeGap = await open(old.sessionId);
    await append(beforeGap, 'Преди прекъсването.');
    const stream = await open(old.sessionId);
    const startId = await append(stream, first);
    const endId = await append(stream, second, 20);
    await store.stop(owner, stream.sessionId);
    await expect.poll(() => state(endId), wait).toBe('completed');
    expect(await state(privateId)).toBe('completed');
    expect(extract.mock.calls.map(([context]) => context)).toEqual([
      ['Преди прекъсването.'], [first], [first, second],
    ]);
    const result = await db.query('select * from claims where segment_id = $1', [endId]);
    expect(result.rows).toMatchObject([{
      start_segment_id: startId, start_offset: 0, end_offset: second.length, quote, route: 'statistics',
    }]);
    const claimId = result.rows[0].id;
    const jobs = await queue.findJobs(VERIFICATION_QUEUE, { id: claimId });
    expect(jobs.map(j => j.data)).toEqual([{ claimId }]);

    await queue.deleteJob(EXTRACTION_QUEUE, endId);
    await queue.send(EXTRACTION_QUEUE, { segmentId: endId }, { id: endId });
    await expect.poll(() => state(endId), wait).toBe('completed');
    expect(extract).toHaveBeenCalledTimes(3);
    expect((await db.query('select id from claims where segment_id = $1', [endId])).rows).toEqual([{ id: claimId }]);
  }, 25_000);

  test('publishes during recording with only the last three segments in context', async () => {
    const quote = 'Безработицата беше 5%.';
    const inputs: string[][] = [];
    await restart(async context => {
      inputs.push(context);
      return { claims: context.at(-1) === quote ? [{ quote, route: 'statistics' }] : [] };
    });
    const stream = await open();
    await append(stream, 'Начало.');
    await append(stream, 'По темата.', 20);
    await append(stream, 'България през 2024 г.', 40);
    const id = await append(stream, quote, 60);
    await expect.poll(() => state(id), wait).toBe('completed');
    expect(inputs.at(-1)).toEqual(['По темата.', 'България през 2024 г.', quote]);
    const rows = await db.query(`
      select c.quote, s.stopped_at from claims c
      join transcript_segments t on t.id = c.segment_id
      join recording_sessions s on s.id = t.session_id
      where c.segment_id = $1`, [id]);
    expect(rows.rows).toEqual([{ quote, stopped_at: null }]);
  }, 20_000);

  test('missing verification queue rolls back claims and completion, then retries after restart', async () => {
    const quote = 'Инфлацията е 3%.';
    const extract: ExtractClaims = async () => ({ claims: [{ route: 'statistics', quote }] });
    await restart(extract);
    const stream = await open();
    await queue.deleteQueue(VERIFICATION_QUEUE);
    const id = await append(stream, quote);
    await expect.poll(() => state(id), wait).toBe('retry');
    expect((await db.query('select extracted_at from transcript_segments where id = $1', [id])).rows[0].extracted_at)
      .toBeNull();
    expect((await db.query('select id from claims where segment_id = $1', [id])).rowCount).toBe(0);
    await restart(extract);
    await expect.poll(() => state(id), wait).toBe('completed');
    const result = await db.query('select id from claims where segment_id = $1', [id]);
    expect(result.rows).toHaveLength(1);
    expect(await queue.findJobs(VERIFICATION_QUEUE, { id: result.rows[0].id })).toHaveLength(1);
  }, 30_000);
});
