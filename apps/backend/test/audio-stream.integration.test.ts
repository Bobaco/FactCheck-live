import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Kysely, sql } from 'kysely';
import { escapeIdentifier, Pool } from 'pg';
import { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { setupOpenApi } from '../src/openapi.js';
import { AppModule } from '../src/app.module.js';
import { audioOwner } from '../src/audio/audio-access.js';
import { SessionStreams } from '../src/sessions/session-streams.js';
import { EXTRACTION_QUEUE } from '../src/claims/claim-worker.js';
import { sessionDialect, SessionStore } from '../src/sessions/session-store.js';
import { dataset, proposedRate } from './eurostat-fixture.js';

// Exercise the real transport and adapter, replacing only Microsoft's network SDK.
const speech = vi.hoisted(() => ({
  config: { speechRecognitionLanguage: '' },
  format: vi.fn(),
  write: vi.fn(),
  eof: vi.fn(),
  close: vi.fn(),
  partial: vi.fn<(text: string) => void>(),
  final: vi.fn<(text: string, offset?: number, duration?: number) => void>(),
  stopped: () => {},
  cancel: () => {},
}));

vi.mock('microsoft-cognitiveservices-speech-sdk', () => ({
  default: {
    SpeechConfig: { fromSubscription: () => speech.config },
    AudioStreamFormat: { getWaveFormatPCM: speech.format },
    AudioInputStream: { createPushStream: () => ({ write: speech.write, close: speech.eof }) },
    AudioConfig: { fromStreamInput: () => ({ close: vi.fn() }) },
    ResultReason: { RecognizedSpeech: 3 },
    CancellationReason: { EndOfStream: 1 },
    SpeechRecognizer: class {
      recognizing = vi.fn();
      recognized = vi.fn();
      canceled = vi.fn();
      sessionStopped = vi.fn();
      close = speech.close;
      startContinuousRecognitionAsync(ready: () => void) {
        speech.partial.mockImplementation(text => this.recognizing(this, { result: { text } }));
        speech.final.mockImplementation((text, offset = 0, duration = 500_000) =>
          this.recognized(this, { result: { text, reason: 3, offset, duration } }));
        speech.cancel = () => this.canceled(this, { reason: 0, errorDetails: 'private' });
        speech.stopped = () => {
          this.canceled(this, { reason: 1 });
          this.sessionStopped();
        };
        ready();
      }
    },
  },
}));

const token = randomBytes(16).toString('hex');
let app: INestApplication | undefined;

async function start(secret = token, environment = 'test', databaseUrl?: string) {
  vi.stubEnv('AUDIO_STREAM_TOKEN', secret);
  vi.stubEnv('NODE_ENV', environment);
  app = await NestFactory.create(AppModule.development(databaseUrl), { logger: false });
  setupOpenApi(app, environment);
  await app.listen(0, '127.0.0.1');
  const url = new URL('/v1/audio', await app.getUrl());
  url.protocol = 'ws:';
  return url;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await app?.close();
  vi.unstubAllGlobals();
  app = undefined;
  vi.clearAllMocks();
});

function connect(url: URL, secret = token) {
  return new WebSocket(url, { headers: { Authorization: `Bearer ${secret}` } });
}

test('acknowledges cumulative PCM bytes in order and starts fresh after reconnect', async () => {
  vi.stubEnv('AZURE_SPEECH_KEY', 'test');
  vi.stubEnv('AZURE_SPEECH_REGION', 'westeurope');
  const url = await start();
  for (let attempt = 0; attempt < 2; attempt++) {
    const client = connect(url);
    await once(client, 'open');
    let total = 0;
    for (const size of [3200, 1600]) {
      const reply = once(client, 'message');
      client.send(Buffer.alloc(size));
      total += size;
      expect(await reply).toEqual([Buffer.from(String(total)), false]);
    }
    client.close();
    await once(client, 'close');
  }
  expect(speech.write).not.toHaveBeenCalled();
});

async function openSpeech(key = 'test') {
  vi.stubEnv('AZURE_SPEECH_KEY', key);
  vi.stubEnv('AZURE_SPEECH_REGION', 'westeurope');
  const client = new WebSocket(await start(), {
    headers: { Authorization: `Bearer ${token}`, 'X-Transcription': 'bg-BG' },
  });
  await once(client, 'open');
  return client;
}

test('streams exact PCM and drains the last Bulgarian phrase after stop', async () => {
  const client = await openSpeech();
  const messages: string[] = [];
  client.on('message', data => messages.push(data.toString()));
  const pcm = Buffer.from([1, 0, 0, 128]);
  client.send(pcm);
  await once(client, 'message');
  expect(speech.config.speechRecognitionLanguage).toBe('bg-BG');
  expect(speech.format).toHaveBeenCalledWith(16000, 16, 1);
  expect(speech.write).toHaveBeenCalledWith(Uint8Array.from(pcm).buffer);
  speech.partial('Не е');
  client.send('stop');
  await vi.waitFor(() => expect(speech.eof).toHaveBeenCalledOnce());
  expect(speech.close).not.toHaveBeenCalled();
  speech.final('Не е 15%.');
  speech.stopped();
  expect((await once(client, 'close'))[0]).toBe(1000);
  expect(messages).toEqual([
    '4', JSON.stringify({ kind: 'partial', text: 'Не е' }),
    JSON.stringify({ kind: 'final', text: 'Не е 15%.' }), 'done',
  ]);
  expect(speech.close).toHaveBeenCalledOnce();
});

test('fails explicitly without Azure credentials', async () => {
  const client = await openSpeech('');
  client.send(Buffer.alloc(2));
  expect((await once(client, 'close'))[0]).toBe(1011);
  expect(speech.write).not.toHaveBeenCalled();
});

test('rejects invalid provider timing instead of confirming the phrase', async () => {
  const client = await openSpeech();
  client.send(Buffer.alloc(2));
  await once(client, 'message');
  speech.final('Невалидно време', -1);
  expect((await once(client, 'close'))[0]).toBe(1011);
});

test('provider cancellation closes the stream without exposing error details', async () => {
  const client = await openSpeech();
  client.send(Buffer.alloc(2));
  await once(client, 'message');
  speech.cancel();
  expect(await once(client, 'close')).toEqual([1011, Buffer.from('Speech unavailable')]);
  expect(speech.close).toHaveBeenCalledOnce();
});

test('disconnect releases the audio stream and recognizer', async () => {
  const client = await openSpeech();
  client.send(Buffer.alloc(2));
  await once(client, 'message');
  client.terminate();
  await vi.waitFor(() => expect(speech.close).toHaveBeenCalledOnce());
  expect(speech.eof).toHaveBeenCalledOnce();
});

test('rejects invalid credentials before accepting audio', async () => {
  const url = await start();
  await expect(once(new WebSocket(url), 'open')).rejects.toThrow('401');
  await expect(once(connect(url, randomBytes(16).toString('hex')), 'open')).rejects.toThrow('401');
});

test.each([['', 'test'], ['bad', 'test'], [token, 'production']])(
  'keeps the transport disabled for configuration %#',
  async (secret, environment) => {
    const url = await start(secret, environment);
    await expect(once(connect(url), 'open')).rejects.toThrow();
    expect((await fetch(new URL('/health', await app?.getUrl()))).status).toBe(200);
  },
);

test.each([
  { data: 'text', code: 1003 },
  { data: Buffer.alloc(0), code: 1003 },
  { data: Buffer.alloc(3), code: 1003 },
  { data: Buffer.alloc(16002), code: 1009 },
])('rejects malformed or oversized frames %#', async ({ data, code }) => {
  const client = connect(await start());
  await once(client, 'open');
  client.send(data);
  const [closed] = await once(client, 'close');
  expect(closed).toBe(code);
});

test('bounds concurrent streams and closes a burst above the audio budget', async () => {
  const url = await start();
  const client = connect(url);
  await once(client, 'open');
  const [busy] = await once(connect(url), 'close');
  expect(busy).toBe(1013);
  const closed = once(client, 'close');
  for (let i = 0; i < 5; i++) client.send(Buffer.alloc(16000));
  expect((await closed)[0]).toBe(1008);
});

function sessionRequest(url: URL, path = '', secret = token) {
  const endpoint = new URL('/v1/sessions' + path, url);
  endpoint.protocol = 'http:';
  return fetch(endpoint, { method: 'POST', headers: { Authorization: `Bearer ${secret}` } });
}

function sessionResults(url: URL, id: string, secret = token) {
  const endpoint = new URL('/v1/sessions/' + id + '/results', url);
  endpoint.protocol = 'http:';
  return fetch(endpoint, { headers: { Authorization: `Bearer ${secret}` } });
}

test('documents authenticated session creation, results and stop', async () => {
  await start();
  const spec = await (await fetch(new URL('/openapi.json', await app?.getUrl()))).json();
  expect(spec.components.securitySchemes.bearer.scheme).toBe('bearer');
  const create = spec.paths['/v1/sessions'].post;
  const stop = spec.paths['/v1/sessions/{id}/stop'].post;
  const results = spec.paths['/v1/sessions/{id}/results'].get;
  expect(Object.keys(results.responses)).toEqual(['200', '400', '401', '404', '503']);
  expect(results.responses[200].content['application/json'].schema.$ref).toBe('#/components/schemas/SessionResults');
  expect(spec.components.schemas.SessionResults.properties.claims.items.$ref).toBe('#/components/schemas/LiveClaim');
  expect(spec.components.schemas.LiveClaim.properties.reason.enum)
    .toEqual(expect.arrayContaining(['rounded_match', 'missing_country', 'verification_failed', null]));
  expect(spec.components.schemas.LiveClaim.properties.status.enum).toEqual(['pending', 'completed', 'failed']);
  for (const operation of [create, stop, results]) expect(operation.security).toEqual([{ bearer: [] }]);
  expect(Object.keys(create.responses)).toEqual(['200', '201', '401', '503']);
  expect(Object.keys(stop.responses)).toEqual(['204', '400', '401', '404', '503']);
});

test('requires pairing even in explicit transcription-only mode', async () => {
  const url = await start();
  expect((await sessionRequest(url, '', 'bad')).status).toBe(401);
  const response = await sessionRequest(url);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ id: null });
  expect((await sessionResults(url, randomUUID(), 'bad')).status).toBe(401);
  expect((await sessionResults(url, randomUUID())).status).toBe(503);
});

test('a configured but unavailable database does not silently disable persistence', async () => {
  const url = await start(token, 'test', 'postgresql://127.0.0.1:1/unreachable');
  expect((await sessionRequest(url)).status).toBe(503);
  expect((await fetch(new URL('/health', await app?.getUrl()))).status).toBe(200);
});

const serverUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!serverUrl)('live transcript persistence against PostgreSQL', () => {
  const name = `sessions_test_${randomUUID().replaceAll('-', '')}`;
  let connectionString: string;
  let admin: Pool;
  let db: Pool;
  let queue: PgBoss;
  let created = false;

  beforeAll(async () => {
    if (!serverUrl) throw new Error('TEST_DATABASE_URL required');
    admin = new Pool({ connectionString: serverUrl });
    await admin.query(`CREATE DATABASE ${escapeIdentifier(name)}`);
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
      await queue?.stop();
      await db?.end();
      if (created) await admin.query(`DROP DATABASE ${escapeIdentifier(name)}`);
    } finally {
      await admin?.end();
    }
  }, 15_000);

  test('discards a timed-out client before the next checkout', async () => {
    const pool = new Pool({ connectionString, max: 1, query_timeout: 250 });
    const database = new Kysely({ dialect: sessionDialect(pool) });
    const pid = async () => (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(database)).rows[0].pid;
    try {
      const original = await pid();
      expect(await pid()).toBe(original);
      await expect(sql`select pg_sleep(2)`.execute(database)).rejects.toThrow('Query read timeout');
      expect(await pid()).not.toBe(original);
    } finally {
      await database.destroy();
    }
  });

  async function begin(environment = 'test') {
    vi.stubEnv('AZURE_SPEECH_KEY', 'offline');
    vi.stubEnv('AZURE_SPEECH_REGION', 'westeurope');
    const url = await start(token, environment, connectionString);
    const response = await sessionRequest(url);
    expect(response.status).toBe(201);
    const { id } = await response.json();
    if (typeof id !== 'string') throw new Error('Missing recording session');
    return { url, id };
  }

  function stream(url: URL, id: string, secret = token) {
    return new WebSocket(url, { headers: {
      Authorization: `Bearer ${secret}`, 'X-Transcription': 'bg-BG', 'X-Session-Id': id,
    } });
  }

  async function segments(id: string) {
    return (await db.query(
      'select id, sequence, offset_ticks, duration_ticks, text from transcript_segments where session_id = $1 order by sequence',
      [id],
    )).rows;
  }

  test('a streamed final reaches a sourced verdict through both queues before Stop', async () => {
    const quote = 'През 2024 г. безработицата в България беше 15%.';
    const claims = [
      { quote: 'Невалиден цитат.', route: 'statistics', statistic: null },
      { quote: quote.toLowerCase(), route: 'statistics', statistic: proposedRate(15) },
    ];
    const localFetch = fetch;
    const request: typeof fetch = async (input, init) => {
      if (input instanceof URL && input.hostname === '127.0.0.1') return localFetch(input, init);
      if (input === 'https://api.openai.com/v1/responses') {
        return Response.json({ status: 'completed', output: [{ type: 'message', content: [
          { type: 'output_text', text: JSON.stringify({ claims }) },
        ] }] });
      }
      if (String(input).startsWith('https://ec.europa.eu/eurostat/')) return Response.json(dataset());
      throw new Error('Unexpected request');
    };
    vi.stubGlobal('fetch', request);
    vi.stubEnv('CLAIM_EXTRACTION_ENABLED', 'true');
    vi.stubEnv('OPENAI_API_KEY', 'offline');
    const { url, id } = await begin('development');
    const empty = await sessionResults(url, id);
    expect(empty.status).toBe(200);
    expect(empty.headers.get('cache-control')).toBe('no-store');
    expect(await empty.json()).toEqual({
      hasPendingWork: false, pendingExtractions: 0, failedExtractions: 0, disabledSegments: 0, claims: [],
    });
    const client = stream(url, id);
    try {
      await once(client, 'open');
      client.send(Buffer.alloc(3200));
      await once(client, 'message');
      speech.final(quote);
      await once(client, 'message');
      await expect.poll(async () => (await db.query(`
        select c.quote, v.verdict, v.evidence from transcript_segments t
        join claims c on c.segment_id = t.id join claim_verifications v on v.claim_id = c.id
        where t.session_id = $1`, [id])).rows, { timeout: 8000, interval: 100 }).toMatchObject([{
        quote, verdict: 'REFUTED', evidence: { publisher: 'Eurostat', dataset: 'une_rt_a', value: 4.5 },
      }]);
      const snapshot = await (await sessionResults(url, id)).json();
      expect(snapshot).toMatchObject({
        hasPendingWork: false,
        claims: [{
          id: expect.any(String), quote, status: 'completed', verdict: 'REFUTED', reason: 'different_value',
          statistic: { value: 15, unit: 'percent', year: 2024 }, difference: 10.5,
          evidence: { publisher: 'Eurostat', value: 4.5, url: expect.stringMatching(/^https:\/\/ec\.europa\.eu\//) },
        }],
      });
      expect(await (await sessionResults(url, id)).json()).toEqual(snapshot);
      expect(client.readyState).toBe(WebSocket.OPEN);
    } finally {
      client.terminate();
    }
  }, 15_000);

  test('commits during recording, deduplicates finals and drains the last phrase before done', async () => {
    const { url, id } = await begin();
    const client = stream(url, id);
    await once(client, 'open');
    const messages: string[] = [];
    client.on('message', data => messages.push(data.toString()));
    client.send(Buffer.alloc(3200));
    await once(client, 'message');
    speech.partial('Безработицата');
    await once(client, 'message');
    expect(await segments(id)).toEqual([]);
    speech.final('Безработицата не е 15%.', 50_000);
    await once(client, 'message');
    const [first] = await segments(id);
    expect(first).toMatchObject({
      sequence: 1, offset_ticks: '50000', duration_ticks: '500000', text: 'Безработицата не е 15%.',
    });
    const jobs = await queue.findJobs(EXTRACTION_QUEUE, { id: first.id });
    expect(jobs).toHaveLength(1);
    expect(jobs[0].data).toEqual({ segmentId: first.id });
    expect((await db.query('select stopped_at from recording_sessions where id = $1', [id])).rows[0].stopped_at).toBeNull();

    speech.final('Безработицата не е 15%.', 50_000);
    client.send('stop');
    await vi.waitFor(() => expect(speech.eof).toHaveBeenCalledOnce());
    speech.final('Тя е 5%.', 600_000, 400_000);
    speech.stopped();
    expect((await once(client, 'close'))[0]).toBe(1000);
    expect(messages.slice(2)).toEqual([
      JSON.stringify({ kind: 'final', text: 'Безработицата не е 15%.' }),
      JSON.stringify({ kind: 'final', text: 'Тя е 5%.' }), 'done',
    ]);
    const rows = await segments(id);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ sequence: 2, offset_ticks: '600000', text: 'Тя е 5%.' });
    expect((await sessionRequest(url, `/${id}/stop`)).status).toBe(204);
    expect((await sessionRequest(url, `/${id}/stop`)).status).toBe(204);
    expect(await (await sessionResults(url, id)).json()).toEqual({
      hasPendingWork: false, pendingExtractions: 0, failedExtractions: 0, disabledSegments: 2, claims: [],
    });
    await expect(once(stream(url, id), 'open')).rejects.toThrow('404');
    await app?.close();
    app = undefined;
    await start(token, 'test', connectionString);
    expect(await segments(id)).toEqual(rows);
    for (const row of rows) {
      expect(await queue.findJobs(EXTRACTION_QUEUE, { id: row.id })).toHaveLength(1);
    }
  }, 15_000);

  async function state(id: string) {
    const result = await db.query(
      'select stopped_at is not null as stopped, interrupted_at is not null as interrupted from recording_sessions where id = $1',
      [id],
    );
    return result.rows[0];
  }

  test('a lost append response cannot block the next recording', async () => {
    const { url, id } = await begin();
    if (!app) throw new Error('Missing test backend');
    let release: () => void = () => {};
    const stalled = new Promise<boolean>(resolve => { release = () => resolve(false); });
    const append = vi.spyOn(app.get(SessionStore), 'append').mockReturnValueOnce(stalled);
    const client = stream(url, id);
    try {
      await once(client, 'open');
      client.send(Buffer.alloc(3200));
      await once(client, 'message');
      speech.final('Няма отговор.');
      await vi.waitFor(() => expect(append).toHaveBeenCalledOnce());
      client.send('stop');
      await vi.waitFor(() => expect(speech.eof).toHaveBeenCalledOnce());
      const closed = once(client, 'close');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      speech.stopped();
      await vi.advanceTimersByTimeAsync(5_000);
      vi.useRealTimers();
      expect((await closed)[0]).toBe(1011);
      await expect.poll(() => state(id)).toMatchObject({ interrupted: true });
      const next = stream(url, id);
      await once(next, 'open');
      next.terminate();
    } finally {
      vi.useRealTimers();
      release();
      append.mockRestore();
      client.terminate();
    }
  });

  test('rolls back a locked append before the drain deadline', async () => {
    const { url, id } = await begin();
    const client = stream(url, id);
    await once(client, 'open');
    client.send(Buffer.alloc(3200));
    await once(client, 'message');
    client.send('stop');
    await vi.waitFor(() => expect(speech.eof).toHaveBeenCalledOnce());
    const lock = await db.connect();
    try {
      await lock.query('begin');
      const holder = await lock.query('select pg_backend_pid() as pid from recording_sessions where id = $1 for update', [id]);
      const closed = once(client, 'close');
      speech.final('Забавена фраза.');
      await expect.poll(async () => {
        const blocked = await db.query(`
          select pid from pg_stat_activity
          where datname = current_database() and pid <> pg_backend_pid()
            and query ilike '%for update%' and $1 = any(pg_blocking_pids(pid))
        `, [holder.rows[0].pid]);
        return blocked.rowCount;
      }, { timeout: 2_000 }).toBe(1);
      speech.stopped();
      expect((await closed)[0]).toBe(1011);
      const unlocked = await db.query('select id from recording_sessions where id = $1 for update skip locked', [id]);
      expect(unlocked.rowCount).toBe(0);
    } finally {
      await lock.query('rollback');
      lock.release();
    }
    await expect.poll(() => state(id)).toMatchObject({ interrupted: true });
    expect(await segments(id)).toEqual([]);
  }, 10_000);

  test('REST Stop closes only its own stream, drains accepted finals and prevents reopening', async () => {
    const { url, id } = await begin();
    const client = stream(url, id.toUpperCase());
    await once(client, 'open');
    expect((await sessionRequest(url, `/${randomUUID()}/stop`)).status).toBe(404);
    client.send(Buffer.alloc(3200));
    await once(client, 'message');
    const closed = once(client, 'close');
    speech.final('Запазена фраза.');
    expect((await sessionRequest(url, `/${id}/stop`)).status).toBe(204);
    expect((await closed)[0]).toBe(1000);
    expect(speech.close).toHaveBeenCalledOnce();
    expect(await segments(id)).toMatchObject([{ text: 'Запазена фраза.' }]);
    expect(await state(id)).toEqual({ stopped: true, interrupted: false });
    await expect(once(stream(url, id), 'open')).rejects.toThrow('404');
  });

  test('retains accepted phrases across disconnects when the next stream resets offsets', async () => {
    const { url, id } = await begin();
    for (const text of ['Първа фраза.', 'След прекъсването.']) {
      const client = stream(url, id.toUpperCase());
      await once(client, 'open');
      await expect.poll(() => state(id)).toEqual({ stopped: false, interrupted: false });
      client.send(Buffer.alloc(3200));
      await once(client, 'message');
      speech.final(text, 0);
      expect((await once(client, 'message'))[0].toString()).toBe(JSON.stringify({ kind: 'final', text }));
      client.terminate();
      await expect.poll(() => state(id)).toEqual({ stopped: false, interrupted: true });
      await vi.waitFor(() => expect(speech.close).toHaveBeenCalledOnce());
      // A verified handshake without an attached socket must not clear the gap.
      const owner = audioOwner(`Bearer ${token}`);
      if (!app || !owner) throw new Error('Missing test backend');
      await app.get(SessionStreams).open(owner, id, recording => expect(recording).toBeDefined());
      expect(await state(id)).toMatchObject({ interrupted: true });
      speech.close.mockClear();
    }
    expect(await segments(id)).toMatchObject([
      { sequence: 1, offset_ticks: '0', text: 'Първа фраза.' },
      { sequence: 2, offset_ticks: '0', text: 'След прекъсването.' },
    ]);
  });

  test('rejects invalid IDs, unknown sessions and sessions owned by another token', async () => {
    const { url, id } = await begin();
    expect((await sessionResults(url, 'bad')).status).toBe(400);
    expect((await sessionResults(url, randomUUID())).status).toBe(404);
    await expect(once(stream(url, 'bad'), 'open')).rejects.toThrow('400');
    await expect(once(stream(url, randomUUID()), 'open')).rejects.toThrow('404');
    const other = randomBytes(16).toString('hex');
    vi.stubEnv('AUDIO_STREAM_TOKEN', other);
    await expect(once(stream(url, id, other), 'open')).rejects.toThrow('404');
    expect((await sessionResults(url, id, other)).status).toBe(404);
    expect((await sessionRequest(url, `/${id}/stop`, other)).status).toBe(404);
    expect(speech.write).not.toHaveBeenCalled();
  });

  test('rolls back a final and reports failure instead of done if the queue disappears', async () => {
    const { url, id } = await begin();
    const client = stream(url, id);
    await once(client, 'open');
    client.send(Buffer.alloc(3200));
    await once(client, 'message');
    await queue.deleteQueue(EXTRACTION_QUEUE);
    const messages: string[] = [];
    client.on('message', data => messages.push(data.toString()));
    client.send('stop');
    await vi.waitFor(() => expect(speech.eof).toHaveBeenCalledOnce());
    speech.final('Този текст не трябва да остане.');
    speech.stopped();
    expect((await once(client, 'close'))[0]).toBe(1011);
    expect(messages).toEqual([]);
    expect(await segments(id)).toEqual([]);
  });
});
