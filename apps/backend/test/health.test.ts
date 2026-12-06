import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { expect, test } from 'vitest';
import { AppModule } from '../src/app.module.js';

test('serves the health endpoint over HTTP', async () => {
  const app = await NestFactory.create(AppModule, { logger: false });

  try {
    await app.listen(0, '127.0.0.1');
    const response = await fetch(new URL('/health', await app.getUrl()));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
  } finally {
    await app.close();
  }
});
