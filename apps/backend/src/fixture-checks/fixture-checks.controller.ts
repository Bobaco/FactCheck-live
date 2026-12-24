import { Controller, Get, Inject, NotFoundException, Param, ParseUUIDPipe, Put, Res } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiResponse } from '@nestjs/swagger';
import { FixtureCheck } from './fixture-check.js';
import { FixtureChecksService } from './fixture-checks.service.js';

@ApiParam({ name: 'id', format: 'uuid', description: 'Client-generated UUID v4' })
@ApiResponse({ status: 400, description: 'Invalid UUID v4' })
@ApiResponse({ status: 404, description: 'Check not found' })
@ApiResponse({ status: 503, description: 'Fixture service unavailable' })
@Controller('fixtures/checks')
export class FixtureChecksController {
  constructor(@Inject(FixtureChecksService) private readonly checks: FixtureChecksService) {}

  @Put(':id')
  @ApiOperation({ summary: 'Queue a sample check once per ID. No request body required.' })
  @ApiResponse({ status: 201, description: 'Created and queued', type: FixtureCheck })
  @ApiResponse({ status: 200, description: 'Existing check', type: FixtureCheck })
  @ApiResponse({ status: 429, description: 'Fixture storage limit reached' })
  async submit(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Res({ passthrough: true }) response: { status(code: number): void },
  ): Promise<FixtureCheck> {
    const { check, created } = await this.checks.submit(id);
    if (!check) throw new NotFoundException();
    if (created) response.status(201);
    return check;
  }

  @Get(':id')
  @ApiOperation({ summary: 'Poll a sample check until completed or failed' })
  @ApiResponse({ status: 200, description: 'Current check', type: FixtureCheck })
  async get(@Param('id', new ParseUUIDPipe({ version: '4' })) id: string): Promise<FixtureCheck> {
    const check = await this.checks.get(id);
    if (!check) throw new NotFoundException();
    return check;
  }
}
