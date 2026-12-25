import { randomUUID } from 'node:crypto';
import { Kysely, sql } from 'kysely';
import { escapeIdentifier, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { EurostatCache } from '../src/evidence/eurostat-cache.js';
import { sessionDialect, SessionStore } from '../src/sessions/session-store.js';
import type { Database } from '../src/sessions/session-store.js';
import { dataset, population, unemployment } from './eurostat-fixture.js';

const serverUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!serverUrl)('Eurostat cache', () => {
  const name = 'eurostat_test_' + randomUUID().replaceAll('-', '');
  const signal = new AbortController().signal;
  let admin: Pool;
  let db: Kysely<Database>;
  let created = false;

  beforeAll(async () => {
    if (!serverUrl) throw new Error('Missing test database');
    admin = new Pool({ connectionString: serverUrl });
    await admin.query('create database ' + escapeIdentifier(name));
    created = true;
    const url = new URL(serverUrl);
    url.pathname = '/' + name;
    const store = new SessionStore(url.href);
    store.onModuleInit();
    await store.onModuleDestroy();
    db = new Kysely({ dialect: sessionDialect(new Pool({ connectionString: url.href })) });
  }, 15_000);

  afterAll(async () => {
    try {
      await db?.destroy();
      if (created) await admin.query('drop database ' + escapeIdentifier(name));
    } finally {
      await admin?.end();
    }
  }, 15_000);

  test('shares one lookup across claims, but isolates different years and indicators', async () => {
    const earlier = { ...unemployment, year: 2023 };
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ...dataset(), status: { 0: 'b' } }))
      .mockResolvedValueOnce(Response.json(dataset(earlier)))
      .mockResolvedValueOnce(Response.json(dataset(population)));
    const cache = new EurostatCache(db, request);
    const [first, second] = await Promise.all([4, 15].map(value => {
      const claim = { ...unemployment, value };
      return cache.get(claim, signal);
    }));
    expect(second).toEqual(first);
    expect(first).toMatchObject({ value: 4.5, flags: 'b' });
    expect(await new EurostatCache(db, request).get(unemployment, signal)).toEqual(first);
    expect(request).toHaveBeenCalledTimes(1);
    expect((await cache.get(earlier, signal)).dimensions.time).toBe('2023');
    expect((await cache.get(population, signal)).value).toBe(6500000);
    expect(request).toHaveBeenCalledTimes(3);
  });

  test('one cancelled caller cannot cancel another lookup of the same observation', async () => {
    const series = { ...population, year: 2020 };
    const request = vi.fn<typeof fetch>(async () => Response.json(dataset(series)));
    const cache = new EurostatCache(db, request);
    const first = new AbortController();
    const cancelled = cache.get(series, first.signal);
    const waiting = cache.get(series, signal);
    first.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    await expect(waiting).resolves.toMatchObject({ value: 6500000 });
    expect(request).toHaveBeenCalledTimes(1);
  });

  test('a cancelled lookup with no remaining callers leaves the series retryable', async () => {
    const series = { ...population, year: 2019 };
    const request = vi.fn<typeof fetch>(async () => Response.json(dataset(series)));
    const cache = new EurostatCache(db, request);
    const controller = new AbortController();
    const cancelled = cache.get(series, controller.signal);
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    await expect(cache.get(series, signal)).resolves.toMatchObject({ value: 6500000 });
    expect(request).toHaveBeenCalledTimes(1);
  });

  test.each([
    { year: 2017, revision: 'older', expected: 4.5 },
    { year: 2018, revision: 'same', expected: 3 },
  ])('a later retrieval of the $revision revision races the cache write', async ({ year, revision, expected }) => {
    const series = { ...unemployment, year };
    const body = dataset(series);
    const request = vi.fn<typeof fetch>(async url => {
      // Another backend won the insert with a later retrieval timestamp.
      await db.insertInto('eurostat_cache').values({
        url: String(url), value: 3, flags: null,
        updated_at: new Date(revision === 'older' ? '2024-01-01T00:00:00Z' : body.updated),
        retrieved_at: sql`now() + interval '1 minute'`,
      }).execute();
      return Response.json(body);
    });
    const cache = new EurostatCache(db, request);
    const result = await cache.get(series, signal);
    expect(result.value).toBe(expected);
    expect(await cache.get(series, signal)).toEqual(result);
    expect(request).toHaveBeenCalledTimes(1);
  });

  test('uses the database clock for freshness even when the application clock is behind', async () => {
    const series = { ...unemployment, year: 2019 };
    const request = vi.fn<typeof fetch>(async () => Response.json(dataset(series)));
    const cache = new EurostatCache(db, request);
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2000-01-01T00:00:00Z') });
    try {
      const first = await cache.get(series, signal);
      expect(await cache.get(series, signal)).toEqual(first);
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test('expires after 24 hours, rejects failures and older revisions, then refreshes in place', async () => {
    const series = { ...population, year: 2022 };
    const body = dataset(series);
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(body))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ ...body, updated: '2024-01-01T00:00:00Z' }))
      .mockResolvedValueOnce(Response.json({ ...body, value: { 0: 6400001 }, updated: '2025-05-01T00:00:00Z' }));
    const cache = new EurostatCache(db, request);
    const first = await cache.get(series, signal);
    await db.updateTable('eurostat_cache').where('url', '=', first.url)
      .set({ retrieved_at: sql`now() - interval '23 hours 59 minutes'` }).execute();
    expect((await cache.get(series, signal)).value).toBe(first.value);
    await db.updateTable('eurostat_cache').where('url', '=', first.url)
      .set({ retrieved_at: sql`now() - interval '24 hours'` }).execute();
    await expect(cache.get(series, signal)).rejects.toThrow('503');
    await expect(cache.get(series, signal)).rejects.toThrow('older revision');
    const revised = await cache.get(series, signal);
    expect(revised.value).toBe(6400001);
    expect(await cache.get(series, signal)).toEqual(revised);
    expect(request).toHaveBeenCalledTimes(4);
  });

  test('never caches a malformed response, but retains a published missing value', async () => {
    const series = { ...unemployment, year: 2021 };
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({ ...dataset(series), value: {}, status: { 0: 'c' } }));
    const cache = new EurostatCache(db, request);
    await expect(cache.get(series, signal)).rejects.toThrow('Invalid');
    const missing = await cache.get(series, signal);
    expect(missing).toMatchObject({ value: null, flags: 'c' });
    expect(await cache.get(series, signal)).toEqual(missing);
    expect(request).toHaveBeenCalledTimes(2);
  });
});
