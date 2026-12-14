import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterEach, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { AppModule } from '../src/app.module.js';

const token = randomBytes(16).toString('hex');
let app: INestApplication | undefined;

async function start(secret = token, environment = 'test') {
  vi.stubEnv('AUDIO_STREAM_TOKEN', secret);
  vi.stubEnv('NODE_ENV', environment);
  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const url = new URL('/v1/audio', await app.getUrl());
  url.protocol = 'ws:';
  return url;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await app?.close();
  app = undefined;
});

function connect(url: URL, secret = token) {
  return new WebSocket(url, { headers: { Authorization: `Bearer ${secret}` } });
}

test('acknowledges cumulative PCM bytes in order and starts fresh after reconnect', async () => {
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
