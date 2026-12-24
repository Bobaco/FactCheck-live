import { Controller, Get } from '@nestjs/common';
import { ApiOkResponse, ApiOperation } from '@nestjs/swagger';

@Controller('health')
export class HealthController {
  @Get()
  @ApiOperation({ summary: 'Check HTTP liveness independently of PostgreSQL and speech services' })
  @ApiOkResponse({ schema: {
    type: 'object', required: ['status'], properties: { status: { type: 'string', enum: ['ok'] } },
  } })
  getHealth(): { status: 'ok' } {
    return { status: 'ok' };
  }
}
