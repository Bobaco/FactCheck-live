import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { openAIExtractor } from './claims/openai.js';
import { audioToken } from './audio/audio-access.js';
import { AudioStreamServer } from './audio/audio-stream.server.js';
import { HealthController } from './health/health.controller.js';
import { SessionStore } from './sessions/session-store.js';
import { SessionStreams } from './sessions/session-streams.js';
import { SessionsController } from './sessions/sessions.controller.js';

@Module({
  controllers: [HealthController],
  providers: [AudioStreamServer, SessionStreams],
})
export class AppModule {
  static development(databaseUrl?: string): DynamicModule {
    if (!audioToken()) return { module: AppModule };
    const sessions = { module: AppModule, controllers: [SessionsController] };
    if (!databaseUrl) return sessions;

    const extract = process.env.NODE_ENV !== 'test' && process.env.CLAIM_EXTRACTION_ENABLED === 'true'
      ? openAIExtractor(process.env.OPENAI_API_KEY ?? '')
      : undefined;
    return {
      ...sessions,
      providers: [{ provide: SessionStore, useFactory: () => new SessionStore(databaseUrl, extract) }],
    };
  }
}
