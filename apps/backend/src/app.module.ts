import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { FixtureChecksController } from './fixture-checks/fixture-checks.controller.js';
import { FixtureChecksService } from './fixture-checks/fixture-checks.service.js';
import { HealthController } from './health/health.controller.js';

@Module({
  controllers: [HealthController],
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
