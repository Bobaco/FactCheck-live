import { randomUUID } from 'node:crypto';
import { escapeIdentifier, Pool } from 'pg';
import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { EXTRACTION_QUEUE, VERIFICATION_QUEUE } from '../src/claims/claim-worker.js';
import type { ExtractClaims } from '../src/claims/extract-claims.js';
import { retryExtraction } from '../src/claims/retry-extraction.js';
import { SessionStore } from '../src/sessions/session-store.js';
import type { Recording } from '../src/sessions/session-store.js';
import { dataset, population, proposedPopulation, proposedRate, unemployment } from './eurostat-fixture.js';

const serverUrl = process.env.TEST_DATABASE_URL;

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

  async function restart(extract?: ExtractClaims, request: typeof fetch = async () => Response.json(dataset())) {
    await store?.onModuleDestroy();
    store = new SessionStore(connectionString, extract, request);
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

  async function results(segmentId: string) {
    const { rows } = await db.query(`
      select v.* from claims c join claim_verifications v on v.claim_id = c.id
      where c.segment_id = $1 order by c.start_offset`, [segmentId]);
    return rows;
  }

  test('excludes old recordings and gaps, then extracts split claims after Stop exactly once', async () => {
    await restart();
    const old = await open();
    const privateId = await append(old, 'Преди включването.');
    const first = 'Безработицата в България.';
    const second = 'Не е 15%.';
    const quote = first + ' ' + second;
    const extract = vi.fn<ExtractClaims>(async context => ({
      claims: context.at(-1) === second ? [{ quote, route: 'statistics', statistic: null }] : [],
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
    await queue.deleteJob(EXTRACTION_QUEUE, privateId);
    expect(await retryExtraction(queue, privateId)).toBe(false);
    expect(extract.mock.calls.map(([context]) => context)).toEqual([
      ['Преди прекъсването.'], [first], [first, second],
    ]);
    const result = await db.query('select * from claims where segment_id = $1', [endId]);
    expect(result.rows).toMatchObject([{
      start_segment_id: startId, start_offset: 0, end_offset: second.length, quote, route: 'statistics', statistic: null,
    }]);
    const claimId = result.rows[0].id;
    const jobs = await queue.findJobs(VERIFICATION_QUEUE, { id: claimId });
    expect(jobs.map(j => j.data)).toEqual([{ claimId }]);
    await expect.poll(() => results(endId), wait).toMatchObject([{
      verdict: 'INSUFFICIENT_EVIDENCE', reason: 'no_exact_statistic', evidence: null,
    }]);

    await queue.deleteJob(EXTRACTION_QUEUE, endId);
    await queue.send(EXTRACTION_QUEUE, { segmentId: endId }, { id: endId });
    await expect.poll(() => state(endId), wait).toBe('completed');
    expect(extract).toHaveBeenCalledTimes(3);
    expect((await db.query('select id from claims where segment_id = $1', [endId])).rows).toEqual([{ id: claimId }]);
  }, 25_000);

  test('publishes during recording with only the last three segments in context', async () => {
    const prefix = 'В България през 2024 г.';
    const last = 'Безработицата беше 4,2%.';
    const quote = prefix + ' ' + last;
    const inputs: string[][] = [];
    await restart(async context => {
      inputs.push(context);
      return { claims: context.at(-1) === last
        ? [{ quote, route: 'statistics', statistic: proposedRate(4.2) }] : [] };
    });
    const stream = await open();
    await append(stream, 'Начало.');
    await append(stream, 'По темата.', 20);
    await append(stream, prefix, 40);
    const id = await append(stream, last, 60);
    await expect.poll(() => state(id), wait).toBe('completed');
    expect(inputs.at(-1)).toEqual(['По темата.', prefix, last]);
    const rows = await db.query(`
      select c.quote, c.statistic, s.stopped_at from claims c
      join transcript_segments t on t.id = c.segment_id
      join recording_sessions s on s.id = t.session_id
      where c.segment_id = $1`, [id]);
    expect(rows.rows).toEqual([{
      quote, stopped_at: null,
      statistic: { indicator: 'unemployment_rate', country: 'BG', period: 'annual', year: 2024, value: 4.2, unit: 'percent' },
    }]);
  }, 20_000);

  test('keeps separate statistics and jobs when the speaker changes topics', async () => {
    const claims = [
      { quote: 'През 2024 г. безработицата в България беше 4,2%.', statistic: proposedRate(4.2) },
      { quote: 'Към 1 януари 2023 г. населението на България е 6 500 000 души.', statistic: proposedPopulation(6500000, 2023) },
      { quote: 'Инфлацията в България е 3%.', statistic: null },
    ];
    const extract = vi.fn<ExtractClaims>(async () => ({
      claims: claims.map(claim => ({ ...claim, route: 'statistics' })),
    }));
    const request = vi.fn<typeof fetch>(async url => Response.json(String(url).includes('demo_pjan')
      ? dataset({ ...population, year: 2023 }) : dataset()));
    await restart(extract, request);
    const stream = await open();
    const id = await append(stream, claims.map(c => c.quote).join(' '));
    await expect.poll(() => state(id), wait).toBe('completed');
    expect(extract).toHaveBeenCalledTimes(1);
    const { rows } = await db.query(
      'select id, quote, statistic from claims where segment_id = $1 order by start_offset', [id],
    );
    expect(rows.map(row => row.quote)).toEqual(claims.map(c => c.quote));
    expect(rows.map(row => row.statistic)).toEqual([
      { indicator: 'unemployment_rate', country: 'BG', period: 'annual', year: 2024, value: 4.2, unit: 'percent' },
      { indicator: 'population', country: 'BG', period: 'january_1', year: 2023, value: 6500000, unit: 'persons' },
      null,
    ]);
    for (const row of rows) {
      const jobs = await queue.findJobs(VERIFICATION_QUEUE, { id: row.id });
      expect(jobs.map(job => job.data)).toEqual([{ claimId: row.id }]);
    }
    await expect.poll(() => results(id), wait).toMatchObject([
      { verdict: 'REFUTED', evidence: { value: 4.5, dataset: 'une_rt_a' } },
      { verdict: 'SUPPORTED', evidence: { value: 6500000, dataset: 'demo_pjan' } },
      { verdict: 'INSUFFICIENT_EVIDENCE', evidence: null },
    ]);
  }, 20_000);

  test('keeps a noisy two-part quote and shows a reference without guessing the country', async () => {
    const first = 'През 2020 и четвърта безработицата.';
    const last = 'На се равнява на около 8.9%.';
    const quote = first + ' ' + last;
    const request = vi.fn<typeof fetch>(async () => Response.json(dataset()));
    await restart(async context => ({ claims: context.length === 2
      ? [{ quote, route: 'statistics', statistic: { ...proposedRate(8.9, 2024, true), country: null } }] : [] }), request);
    const recording = await open();
    await append(recording, first);
    const id = await append(recording, last, 20);
    await expect.poll(() => results(id), wait).toMatchObject([{
      verdict: 'INSUFFICIENT_EVIDENCE', reason: 'missing_country',
      evidence: { value: 4.5, dimensions: { geo: 'BG', time: '2024' } },
    }]);
    expect(await store.results(owner, recording.sessionId)).toMatchObject({
      hasPendingWork: false, claims: [{
        quote, verdict: 'INSUFFICIENT_EVIDENCE', reason: 'missing_country', difference: 4.4,
        statistic: { year: 2024, normalizedYear: true, approximate: true, country: null },
        evidence: { country: 'BG', value: 4.5 },
      }],
    });
    const { rows } = await db.query('select quote, statistic from claims where segment_id = $1', [id]);
    expect(rows).toMatchObject([{ quote, statistic: {
      year: 2024, normalizedYear: true, approximate: true, country: null, value: 8.9,
    } }]);
  }, 20_000);

  test('grounds a short answer in the preceding question but never across a reconnect', async () => {
    const topic = 'Каква беше безработицата в България през 2020 и трета година?';
    const quote = 'Около 4%.';
    const request = vi.fn<typeof fetch>(async () => Response.json({
      ...dataset({ ...unemployment, year: 2023 }), value: { 0: 4.2 },
    }));
    await restart(async context => ({ claims: context.at(-1) === quote
      ? [{ quote, route: 'statistics', statistic: proposedRate(4, 2023, true) }] : [] }), request);
    const recording = await open();
    await append(recording, topic);
    const answer = await append(recording, quote, 20);
    const afterGap = await append(await open(recording.sessionId), quote);
    await expect.poll(() => results(answer), wait).toMatchObject([{
      verdict: 'SUPPORTED', reason: 'approximate_match', evidence: { value: 4.2, dimensions: { time: '2023' } },
    }]);
    const live = await store.results(owner, recording.sessionId);
    expect(live?.claims[0]).toMatchObject({ quote, reason: 'approximate_match', difference: 0.2 });
    expect(JSON.stringify(live)).not.toContain(topic);
    await expect.poll(() => results(afterGap), wait).toMatchObject([{
      verdict: 'INSUFFICIENT_EVIDENCE', evidence: null,
    }]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(String(request.mock.calls[0][0])).toBe(
      'https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/une_rt_a?' +
      'lang=en&freq=A&unit=PC_ACT&sex=T&age=Y15-74&geo=BG&time=2023',
    );
  }, 20_000);

  test('keeps the published rate and distinguishes 4% from 4,0% on a shared lookup', async () => {
    const claims = ['4%', '4,0%'].map(rate => ({
      quote: `През 2018 г. безработицата в България беше ${rate}.`, route: 'statistics', statistic: proposedRate(4, 2018),
    }));
    const request = vi.fn<typeof fetch>(async () => Response.json({
      ...dataset({ ...unemployment, year: 2018 }), value: { 0: 4.2 }, status: { 0: 'b' },
    }));
    await restart(async () => ({ claims }), request);
    const stream = await open();
    const id = await append(stream, claims.map(c => c.quote).join(' '));
    await expect.poll(() => results(id), wait).toMatchObject([
      { verdict: 'SUPPORTED', reason: 'rounded_match', evidence: { value: 4.2 } },
      { verdict: 'REFUTED', reason: 'different_value', evidence: { value: 4.2 } },
    ]);
    const snapshot = await store.results(owner, stream.sessionId);
    expect(snapshot?.claims).toMatchObject([
      { quote: claims[0].quote, reason: 'rounded_match', statistic: { value: 4 }, difference: 0.2,
        evidence: { value: 4.2, flags: 'b' } },
      { quote: claims[1].quote, reason: 'different_value', difference: 0.2 },
    ]);
    expect(request).toHaveBeenCalledTimes(1);
  }, 20_000);

  test('a later check finishes during recording while an earlier lookup waits past Stop', async () => {
    const series = { ...unemployment, year: 2020 };
    const slow = 'През 2020 г. безработицата в България беше 4,5%.';
    const fast = 'Към 1 януари 2024 г. населението на България е 6 500 001 души.';
    let release: () => void = () => {};
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const request = vi.fn<typeof fetch>(async url => {
      if (String(url).includes('demo_pjan')) return Response.json(dataset(population));
      await blocked;
      return Response.json(dataset(series));
    });
    await restart(async context => ({ claims: [{
      quote: context.at(-1), route: 'statistics', statistic: context.length === 1 ? proposedRate(4.5, 2020) : proposedPopulation(6500001),
    }] }), request);
    const stream = await open();
    const first = await append(stream, slow);
    const snapshot = () => store.results(owner, stream.sessionId);
    try {
      await expect.poll(() => request.mock.calls.length, wait).toBe(1);
      const second = await append(stream, fast, 20);
      await expect.poll(() => results(second), wait).toMatchObject([{ verdict: 'REFUTED' }]);
      expect(await results(first)).toEqual([]);
      const during = await snapshot();
      expect(during).toMatchObject({
        hasPendingWork: true, claims: [
          { quote: slow, status: 'pending', verdict: null, reason: null, evidence: null, difference: null },
          { quote: fast, status: 'completed', verdict: 'REFUTED', difference: 1, statistic: { unit: 'persons' } },
        ],
      });
      expect(await store.stop(owner, stream.sessionId)).toBe(true);
      expect(await snapshot()).toEqual(during);
    } finally {
      release();
    }
    await expect.poll(() => results(first), wait).toMatchObject([{
      status: 'completed', verdict: 'SUPPORTED', reason: 'exact_match',
      evidence: {
        publisher: 'Eurostat', dataset: 'une_rt_a', value: 4.5, flags: null,
        dimensions: { freq: 'A', unit: 'PC_ACT', age: 'Y15-74', sex: 'T', geo: 'BG', time: '2020' },
        updated: '2025-03-01T09:00:00.000Z', retrievedAt: expect.any(String),
      },
    }]);
    expect(await snapshot()).toMatchObject({
      hasPendingWork: false, claims: [
        { quote: slow, status: 'completed', verdict: 'SUPPORTED', difference: 0 },
        { quote: fast, status: 'completed', verdict: 'REFUTED' },
      ],
    });
  }, 30_000);

  test('retries outages, recovers after restart and never rewrites completed evidence', async () => {
    const quote = 'През 2021 г. безработицата в България беше 15%.';
    const extract = vi.fn<ExtractClaims>(async () => ({
      claims: [{ route: 'statistics', quote, statistic: proposedRate(15, 2021) }],
    }));
    const offline = vi.fn<typeof fetch>(async () => new Response('private provider details', { status: 503 }));
    await restart(extract, offline);
    const stream = await open();
    const segment = await append(stream, quote);
    await store.stop(owner, stream.sessionId);
    await expect.poll(() => results(segment), { ...wait, timeout: 20_000 }).toMatchObject([{
      status: 'failed', verdict: null, reason: 'verification_failed', evidence: null,
    }]);
    expect(offline).toHaveBeenCalledTimes(3);
    const [{ claim_id: id }] = await results(segment);
    const job = async () => (await queue.findJobs(VERIFICATION_QUEUE, { id }))[0];
    await expect.poll(async () => (await job()).state, wait).toBe('failed');
    expect(await store.results(owner, stream.sessionId)).toMatchObject({
      hasPendingWork: false, claims: [{ status: 'failed', verdict: null, reason: 'verification_failed' }],
    });
    expect(JSON.stringify((await job()).output)).not.toContain('private provider details');

    await restart();
    expect((await queue.retry(VERIFICATION_QUEUE, id)).affected).toBe(1);
    // No consumer is running yet, so the retry cannot finish before this read.
    expect(await store.results(owner, stream.sessionId)).toMatchObject({
      hasPendingWork: true, claims: [{ id, status: 'pending', verdict: null, reason: null, evidence: null }],
    });
    const request = vi.fn<typeof fetch>(async () => Response.json(dataset({ ...unemployment, year: 2021 })));
    await restart(extract, request);
    await expect.poll(async () => (await job()).state, wait).toBe('completed');
    expect(await store.results(owner, stream.sessionId)).toMatchObject({
      hasPendingWork: false, claims: [{ id, status: 'completed', verdict: 'REFUTED', reason: 'different_value' }],
    });
    const saved = await results(segment);
    expect(saved).toMatchObject([{ status: 'completed', verdict: 'REFUTED', evidence: { value: 4.5 } }]);

    await db.query('update eurostat_cache set value = 15, updated_at = now() where url = $1', [saved[0].evidence.url]);
    await queue.deleteJob(VERIFICATION_QUEUE, id);
    await queue.send(VERIFICATION_QUEUE, { claimId: id }, { id });
    await expect.poll(async () => (await job()).state, wait).toBe('completed');
    expect(await results(segment)).toEqual(saved);
    expect(request).toHaveBeenCalledTimes(1);
    expect(extract).toHaveBeenCalledTimes(1);
  }, 40_000);

  test('records and queues finals despite worker startup failure, then drains on restart', async () => {
    await db.query(`
      CREATE FUNCTION reject_verification_queue() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'test: verification unavailable';
      END;
      $$;
      CREATE TRIGGER reject_verification_queue BEFORE INSERT ON pgboss.queue
      FOR EACH ROW WHEN (NEW.name = 'verify-claims') EXECUTE FUNCTION reject_verification_queue();
    `);
    const quote = 'Инфлацията е 4%.';
    const extract = vi.fn<ExtractClaims>(async () => ({ claims: [{ route: 'statistics', quote, statistic: null }] }));
    let id: string;
    try {
      await restart(extract);
      const stream = await open();
      id = await append(stream, quote);
      expect(await store.stop(owner, stream.sessionId)).toBe(true);
      await restart();
      expect(await state(id)).toBe('created');
      expect(await store.results(owner, stream.sessionId)).toMatchObject({
        hasPendingWork: true, pendingExtractions: 1, failedExtractions: 0, claims: [],
      });
      expect(extract).not.toHaveBeenCalled();
    } finally {
      await db.query('DROP TRIGGER reject_verification_queue ON pgboss.queue');
    }
    await restart(extract);
    await expect.poll(() => state(id), wait).toBe('completed');
    expect(extract).toHaveBeenCalledTimes(1);
    expect((await db.query('select quote from claims where segment_id = $1', [id])).rows).toEqual([{ quote }]);
  }, 20_000);

  test('keeps malformed output retriable manually without repeating the provider call', async () => {
    const extract = vi.fn<ExtractClaims>(async () => ({ claims: [null] }));
    await restart(extract);
    const stream = await open();
    const id = await append(stream, 'Инфлацията е 6%.');
    await store.stop(owner, stream.sessionId);
    await expect.poll(() => state(id), wait).toBe('failed');
    expect(extract).toHaveBeenCalledTimes(1);
    extract.mockResolvedValue({ claims: [] });
    expect(await retryExtraction(queue, id)).toBe(true);
    await expect.poll(() => state(id), wait).toBe('completed');
    expect(extract).toHaveBeenCalledTimes(2);
  }, 25_000);

  test.each(['failed', 'purged'])('manually retries a %s job and publishes just once', async status => {
    const quote = 'Инфлацията е 6%.';
    const unavailable = vi.fn<ExtractClaims>().mockRejectedValue(new Error('test outage'));
    await restart(unavailable);
    const stream = await open();
    const id = await append(stream, quote);
    await store.stop(owner, stream.sessionId);
    await expect.poll(() => state(id), wait).toBe('failed');
    expect(unavailable).toHaveBeenCalledTimes(3);

    await restart();
    if (status === 'purged') await queue.deleteJob(EXTRACTION_QUEUE, id);
    expect(await store.results(owner, stream.sessionId)).toMatchObject({
      hasPendingWork: false, pendingExtractions: 0, failedExtractions: 1, claims: [],
    });
    expect(await retryExtraction(queue, id)).toBe(true);
    const [job] = await queue.findJobs(EXTRACTION_QUEUE, { id });
    expect(job.state).toBe(status === 'purged' ? 'created' : 'retry');
    expect(job.retryLimit).toBe(status === 'purged' ? 0 : 3);
    expect(await retryExtraction(queue, id)).toBe(false);
    const extract = vi.fn<ExtractClaims>(async () => ({ claims: [{ route: 'statistics', quote, statistic: null }] }));
    await restart(extract);
    await expect.poll(() => state(id), wait).toBe('completed');
    await queue.deleteJob(EXTRACTION_QUEUE, id);
    expect(await retryExtraction(queue, id)).toBe(false);
    expect(extract).toHaveBeenCalledTimes(1);
    const result = await db.query('select id from claims where segment_id = $1', [id]);
    expect(result.rows).toHaveLength(1);
    expect(await queue.findJobs(VERIFICATION_QUEUE, { id: result.rows[0].id })).toHaveLength(1);
  }, 25_000);

  test('records an expired final verification attempt as a failure', async () => {
    const quote = 'През 2019 г. безработицата в България беше 15%.';
    const extract: ExtractClaims = async () => ({
      claims: [{ route: 'statistics', quote, statistic: proposedRate(15, 2019) }],
    });
    const stalled = vi.fn<typeof fetch>((_, init) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    await restart(extract, stalled);
    const stream = await open();
    await expect.poll(() => queue.getQueue(VERIFICATION_QUEUE), wait).toBeTruthy();
    const defaults = await queue.getQueue(VERIFICATION_QUEUE);
    if (!defaults) throw new Error('Missing verification queue');
    const { retryLimit, expireInSeconds } = defaults;
    try {
      await queue.updateQueue(VERIFICATION_QUEUE, { retryLimit: 0, expireInSeconds: 1 });
      const id = await append(stream, quote);
      await store.stop(owner, stream.sessionId);
      await expect.poll(() => results(id), wait).toMatchObject([{
        status: 'failed', verdict: null, reason: 'verification_failed', evidence: null,
      }]);
      expect(stalled).toHaveBeenCalledTimes(1);
      expect(stalled.mock.calls[0][1]?.signal?.aborted).toBe(true);
    } finally {
      await queue.updateQueue(VERIFICATION_QUEUE, { retryLimit, expireInSeconds });
    }
  }, 20_000);

  test('missing verification queue rolls back claims and completion, then retries after restart', async () => {
    const quote = 'През 2024 г. безработицата в България беше 15%.';
    const extract: ExtractClaims = async context => ({
      claims: context.at(-1) === quote ? [{ route: 'statistics', quote, statistic: proposedRate(15) }] : [],
    });
    await restart(extract);
    const stream = await open();
    // Session readiness no longer implies the worker finished creating its queues.
    const first = await append(stream, 'Добър ден.');
    await expect.poll(() => state(first), wait).toBe('completed');
    await queue.deleteQueue(VERIFICATION_QUEUE);
    const id = await append(stream, quote, 20);
    await expect.poll(() => state(id), wait).toBe('retry');
    expect((await db.query('select extracted_at from transcript_segments where id = $1', [id])).rows[0].extracted_at)
      .toBeNull();
    expect((await db.query('select id from claims where segment_id = $1', [id])).rowCount).toBe(0);
    await restart(extract);
    await expect.poll(() => state(id), wait).toBe('completed');
    const result = await db.query('select id, statistic from claims where segment_id = $1', [id]);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].statistic).toMatchObject({ year: 2024, value: 15 });
    expect(await queue.findJobs(VERIFICATION_QUEUE, { id: result.rows[0].id })).toHaveLength(1);
  }, 30_000);
});
