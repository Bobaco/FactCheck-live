import { Controller, Get, Inject, NotFoundException, Param, ParseUUIDPipe, Put } from '@nestjs/common';
import type { FixtureCheck } from './fixture-check.js';
import { FixtureChecksService } from './fixture-checks.service.js';

@Controller('fixtures/checks')
export class FixtureChecksController {
  constructor(@Inject(FixtureChecksService) private readonly checks: FixtureChecksService) {}

  @Put(':id')
  async submit(@Param('id', new ParseUUIDPipe({ version: '4' })) id: string): Promise<FixtureCheck> {
    const check = await this.checks.submit(id);
    if (!check) throw new NotFoundException();
    return check;
  }

  @Get(':id')
  async get(@Param('id', new ParseUUIDPipe({ version: '4' })) id: string): Promise<FixtureCheck> {
    const check = await this.checks.get(id);
    if (!check) throw new NotFoundException();
    return check;
  }
}
