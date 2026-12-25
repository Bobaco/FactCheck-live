import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { expect, test } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { setupOpenApi } from '../src/openapi.js';

test.each(['development', 'production'])('documentation in %s', async environment => {
  const app = await NestFactory.create(AppModule, { logger: false });
  try {
    setupOpenApi(app, environment);
    await app.listen(0, '127.0.0.1');
    const base = await app.getUrl();
    const ui = await fetch(new URL('/docs', base));
    const spec = await fetch(new URL('/openapi.json', base));
    if (environment === 'production') {
      expect([ui.status, spec.status]).toEqual([404, 404]);
    } else {
      expect(await ui.text()).toContain('swagger-ui');
      const document = await spec.json();
      expect(Object.keys(document.paths)).toEqual(['/health']);
      expect(document.paths['/health'].get.responses[200].content['application/json'].schema)
        .toMatchObject({ properties: { status: { enum: ['ok'] } } });
    }
  } finally {
    await app.close();
  }
});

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
