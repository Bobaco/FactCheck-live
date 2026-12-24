import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { setupOpenApi } from './openapi.js';

const app = await NestFactory.create(
  process.env.NODE_ENV === 'production'
    ? AppModule
    : AppModule.development(process.env.DATABASE_URL, process.env.FIXTURE_DATABASE_URL),
);
app.enableShutdownHooks();
setupOpenApi(app);

const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? '3000');
await app.listen(port, host);
