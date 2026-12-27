import {
  Controller, Get, Header, Headers, HttpCode, Inject, NotFoundException, Optional, Param,
  ParseUUIDPipe, Post, Res, ServiceUnavailableException, UnauthorizedException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse } from '@nestjs/swagger';
import { audioOwner } from '../audio/audio-access.js';
import { SessionResults } from './session-results.js';
import { SessionStore } from './session-store.js';
import { SessionStreams } from './session-streams.js';

function requireOwner(authorization?: string) {
  const owner = audioOwner(authorization);
  if (!owner) throw new UnauthorizedException();
  return owner;
}

@ApiBearerAuth()
@ApiResponse({ status: 401, description: 'Missing or invalid pairing token' })
@ApiResponse({ status: 503, description: 'Session storage unavailable' })
@Controller('v1/sessions')
export class SessionsController {
  constructor(
    @Inject(SessionStreams) private readonly streams: SessionStreams,
    @Optional() @Inject(SessionStore) private readonly store?: SessionStore,
  ) {}

  // Without DATABASE_URL the development client can still transcribe without history.
  @Post()
  @ApiOperation({ summary: 'Start a recording session', description: 'Send the returned ID as X-Session-Id on /v1/audio. Omit the header when the ID is null.' })
  @ApiResponse({ status: 201, description: 'Session created', schema: {
    type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } },
  } })
  @ApiResponse({ status: 200, description: 'Transcription only. Storage is disabled.', schema: {
    type: 'object', required: ['id'], properties: { id: { type: 'string', nullable: true, enum: [null] } },
  } })
  async start(
    @Res({ passthrough: true }) response: { status(code: number): void },
    @Headers('authorization') authorization?: string,
  ) {
    const owner = requireOwner(authorization);
    if (this.store) return { id: await this.store.start(owner) };
    response.status(200);
    return { id: null };
  }

  @Get(':id/results')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Read live results for your session, including after Stop',
    description: 'Poll every two seconds in the foreground while recording or awaiting checks. Replace the previous snapshot.' })
  @ApiParam({ name: 'id', format: 'uuid', description: 'Recording session UUID v4' })
  @ApiResponse({ status: 200, type: SessionResults, description: 'Current claims and processing state' })
  @ApiResponse({ status: 400, description: 'Invalid UUID v4' })
  @ApiResponse({ status: 404, description: 'Session not found for this owner' })
  async results(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Headers('authorization') authorization?: string,
  ) {
    const owner = requireOwner(authorization);
    if (!this.store) throw new ServiceUnavailableException('Session storage unavailable');
    const snapshot = await this.store.results(owner, id);
    if (!snapshot) throw new NotFoundException();
    return snapshot;
  }

  // The client drains the WebSocket first. Pending extraction jobs survive Stop.
  @Post(':id/stop')
  @HttpCode(204)
  @ApiOperation({ summary: 'Stop a recording after the audio stream drains. Queued checks continue.' })
  @ApiParam({ name: 'id', format: 'uuid', description: 'Recording session UUID v4' })
  @ApiResponse({ status: 204, description: 'Stopped or already stopped' })
  @ApiResponse({ status: 400, description: 'Invalid UUID v4' })
  @ApiResponse({ status: 404, description: 'Session not found for this owner' })
  async stop(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Headers('authorization') authorization?: string,
  ) {
    const owner = requireOwner(authorization);
    if (!await this.streams.stop(owner, id)) throw new NotFoundException();
  }
}
