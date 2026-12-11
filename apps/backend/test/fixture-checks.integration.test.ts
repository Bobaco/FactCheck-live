import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { escapeIdentifier, Pool } from 'pg';
import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { FIXTURE_QUEUE } from '../src/fixture-checks/fixture-checks.service.js';

const serverUrl = process.env.FIXTURE_TEST_DATABASE_URL;

describe.skipIf(!serverUrl)('queued fixture checks against PostgreSQL', () => {
  const database = `fixture_test_${randomUUID().replaceAll('-', '')}`;
  let admin: Pool | undefined;
  let app: INestApplication | undefined;
  let queue: PgBoss | undefined;
  let databaseCreated = false;
  let connectionString: string;
  let baseUrl: string;

  async function startApp() {
    app = await NestFactory.create(AppModule.withFixtureChecks(connectionString), { logger: false });
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  }

  const endpoint = (id: string) => new URL(`/fixtures/checks/${id}`, baseUrl);

  beforeAll(async () => {
    if (!serverUrl) throw new Error('FIXTURE_TEST_DATABASE_URL is required');
    admin = new Pool({ connectionString: serverUrl });
    await admin.query(`CREATE DATABASE ${escapeIdentifier(database)}`);
    databaseCreated = true;
    const url = new URL(serverUrl);
    url.pathname = `/${database}`;
    connectionString = url.href;
    await startApp();
    queue = new PgBoss({ connectionString });
    await queue.start();
  }, 15_000);

  afterAll(async () => {
    try {
      await queue?.stop();
      await app?.close();
      if (databaseCreated) await admin?.query(`DROP DATABASE ${escapeIdentifier(database)}`);
    } finally {
      await admin?.end();
    }
  }, 15_000);

  test('deduplicates concurrent submissions and serves the same verdict after restart', async () => {
    const id = randomUUID();
    const responses = await Promise.all([
      fetch(endpoint(id), { method: 'PUT' }),
      fetch(endpoint(id), { method: 'PUT' }),
    ]);

    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ id, mode: 'fixture' });
    }

    expect(await queue?.findJobs(FIXTURE_QUEUE, { id })).toHaveLength(1);

    const expected = {
      id,
      mode: 'fixture',
      transcript: 'Две плюс две е четири.',
      status: 'completed',
      result: { verdict: 'SUPPORTED', evidence: '2 + 2 = 4' },
    };

    await expect.poll(async () => {
      const response = await fetch(endpoint(id));
      expect(response.status).toBe(200);
      return response.json();
    }, { timeout: 8_000 }).toMatchObject(expected);

    await app?.close();
    app = undefined;
    await startApp();

    const replay = await fetch(endpoint(id), { method: 'PUT' });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject(expected);
    expect(await queue?.findJobs(FIXTURE_QUEUE, { id })).toHaveLength(1);
  }, 20_000);

  test('rolls back the transcript when enqueueing fails', async () => {
    const id = randomUUID();
    expect(await queue?.send(FIXTURE_QUEUE, null, { id, startAfter: 3_600 })).toBe(id);

    const submit = await fetch(endpoint(id), { method: 'PUT' });
    expect(submit.status).toBe(500);
    const check = await fetch(endpoint(id));
    expect(check.status).toBe(404);
  });

  test('rejects malformed identifiers and reports a missing check', async () => {
    expect((await fetch(endpoint('not-a-uuid'), { method: 'PUT' })).status).toBe(400);
    expect((await fetch(endpoint(randomUUID()))).status).toBe(404);
  });

  test('recovers a queued retry after restarting the app', async () => {
    const id = randomUUID();
    const control = new Pool({ connectionString });
    try {
      await control.query(`
        CREATE FUNCTION reject_fixture_update() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION 'test: result storage temporarily unavailable';
        END;
        $$;
        CREATE TRIGGER reject_fixture_update BEFORE UPDATE ON fixture_checks
        FOR EACH ROW EXECUTE FUNCTION reject_fixture_update();
      `);

      const submitted = await fetch(endpoint(id), { method: 'PUT' });
      expect(submitted.status).toBe(200);
      await expect.poll(async () => {
        const [job] = await queue?.findJobs(FIXTURE_QUEUE, { id }) ?? [];
        return job?.state;
      }, { timeout: 8_000, interval: 100 }).toBe('retry');

      await app?.close();
      app = undefined;
      await control.query('DROP TRIGGER reject_fixture_update ON fixture_checks');
      await startApp();

      await expect.poll(async () => {
        const response = await fetch(endpoint(id));
        expect(response.status).toBe(200);
        return response.json();
      }, { timeout: 8_000 }).toMatchObject({
        id,
        status: 'completed',
        result: { verdict: 'SUPPORTED', evidence: '2 + 2 = 4' },
      });
    } finally {
      await control.end();
    }
  }, 25_000);
});
