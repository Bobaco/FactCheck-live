import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';

const fixtureDatabaseUrl = process.env.NODE_ENV === 'production'
  ? undefined
  : process.env.FIXTURE_DATABASE_URL;
const app = await NestFactory.create(
  fixtureDatabaseUrl ? AppModule.withFixtureChecks(fixtureDatabaseUrl) : AppModule,
);
app.enableShutdownHooks();

const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? '3000');
await app.listen(port, host);
