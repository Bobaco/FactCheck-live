import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { openAIExtractor } from './claims/openai.js';
import { audioToken } from './audio/audio-access.js';
import { AudioStreamServer } from './audio/audio-stream.server.js';
import { FixtureChecksController } from './fixture-checks/fixture-checks.controller.js';
import { FixtureChecksService } from './fixture-checks/fixture-checks.service.js';
import { HealthController } from './health/health.controller.js';
import { SessionStore } from './sessions/session-store.js';
import { SessionStreams } from './sessions/session-streams.js';
import { SessionsController } from './sessions/sessions.controller.js';

@Module({
  controllers: [HealthController],
  providers: [AudioStreamServer, SessionStreams],
})
export class AppModule {
  static development(databaseUrl?: string, fixtureUrl?: string): DynamicModule {
    const base: DynamicModule = fixtureUrl ? this.withFixtureChecks(fixtureUrl) : { module: AppModule };
    if (!audioToken()) return base;
    const extract = databaseUrl && process.env.NODE_ENV !== 'test' && process.env.CLAIM_EXTRACTION_ENABLED === 'true'
      ? openAIExtractor(process.env.OPENAI_API_KEY ?? '')
      : undefined;
    return {
      module: AppModule,
      controllers: [...(base.controllers ?? []), SessionsController],
      providers: [
        ...(base.providers ?? []),
        ...(databaseUrl ? [{ provide: SessionStore, useFactory: () => new SessionStore(databaseUrl, extract) }] : []),
      ],
    };
  }

  static withFixtureChecks(connectionString: string): DynamicModule {
    return {
      module: AppModule,
      controllers: [FixtureChecksController],
      providers: [{
        provide: FixtureChecksService,
        useFactory: () => new FixtureChecksService(connectionString),
      }],
    };
  }
}
