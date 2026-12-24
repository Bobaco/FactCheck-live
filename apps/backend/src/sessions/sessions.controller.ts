import {
  Controller, Headers, HttpCode, Inject, NotFoundException, Optional, Param,
  ParseUUIDPipe, Post, UnauthorizedException,
} from '@nestjs/common';
import { audioOwner } from '../audio/audio-access.js';
import { SessionStore } from './session-store.js';
import { SessionStreams } from './session-streams.js';

function requireOwner(authorization?: string) {
  const owner = audioOwner(authorization);
  if (!owner) throw new UnauthorizedException();
  return owner;
}

@Controller('v1/sessions')
export class SessionsController {
  constructor(
    @Inject(SessionStreams) private readonly streams: SessionStreams,
    @Optional() @Inject(SessionStore) private readonly store?: SessionStore,
  ) {}

  // Without DATABASE_URL the development client can still transcribe without history.
  @Post()
  @HttpCode(200)
  async start(@Headers('authorization') authorization?: string) {
    const owner = requireOwner(authorization);
    return { id: this.store ? await this.store.start(owner) : null };
  }

  // The client drains the WebSocket first. Pending extraction jobs survive Stop.
  @Post(':id/stop')
  @HttpCode(204)
  async stop(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Headers('authorization') authorization?: string,
  ) {
    const owner = requireOwner(authorization);
    if (!await this.streams.stop(owner, id)) throw new NotFoundException();
  }
}
