import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { AudioStreamServer } from './audio/audio-stream.server.js';
import { FixtureChecksController } from './fixture-checks/fixture-checks.controller.js';
import { FixtureChecksService } from './fixture-checks/fixture-checks.service.js';
import { HealthController } from './health/health.controller.js';

@Module({
  controllers: [HealthController],
  providers: [AudioStreamServer],
})
export class AppModule {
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
