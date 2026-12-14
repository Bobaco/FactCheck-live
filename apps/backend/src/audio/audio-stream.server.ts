import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';

const bytesPerSecond = 16_000 * 2;
const maxDurationSeconds = 30 * 60;

/**
 * Development only. Upgrade /v1/audio with Authorization: Bearer <AUDIO_STREAM_TOKEN>.
 * Send 1–8,000 samples per binary frame (16 kHz mono, signed PCM16 LE, no WAV header).
 * A text reply reports cumulative bytes received. Audio is discarded immediately.
 * One connection, 30 min maximum, 10 s idle timeout. Reconnecting resets the count.
 */
@Injectable()
export class AudioStreamServer implements OnApplicationBootstrap, OnModuleDestroy {
  private server?: WebSocketServer;

  constructor(@Inject(HttpAdapterHost) private readonly host: HttpAdapterHost) {}

  onApplicationBootstrap() {
    const token = process.env.AUDIO_STREAM_TOKEN;
    if (process.env.NODE_ENV === 'production' || !token) return;
    if (!/^[a-f0-9]{32}$/.test(token)) {
      Logger.warn('Audio disabled: AUDIO_STREAM_TOKEN must be 32 lowercase hexadecimal characters');
      return;
    }

    const expected = Buffer.from(`Bearer ${token}`);
    const server = new WebSocketServer({
      server: this.host.httpAdapter.getHttpServer(),
      path: '/v1/audio',
      maxPayload: bytesPerSecond / 2,
      verifyClient: ({ req }: { req: IncomingMessage }) => {
        const auth = Buffer.from(req.headers.authorization ?? '');
        return auth.length === expected.length && timingSafeEqual(auth, expected);
      },
    });
    this.server = server;
    server.on('connection', (socket) => {
      socket.on('error', () => socket.terminate());
      if (server.clients.size > 1) {
        socket.close(1013, 'Audio stream already in use');
        return;
      }
      this.receiveAudio(socket);
    });
  }

  onModuleDestroy() {
    for (const socket of this.server?.clients ?? []) socket.terminate();
    this.server?.close();
  }

  private receiveAudio(socket: WebSocket) {
    const idle = setTimeout(() => socket.terminate(), 10_000);
    const deadline = setTimeout(() => socket.close(1000, 'Time limit'), maxDurationSeconds * 1_000);
    socket.once('close', () => {
      clearTimeout(idle);
      clearTimeout(deadline);
    });

    let totalBytes = 0;
    let windowStart = performance.now();
    let windowBytes = 0;
    let frames = 0;
    socket.on('message', (data, binary) => {
      if (socket.readyState !== socket.OPEN) return;
      if (!binary || !Buffer.isBuffer(data) || data.length === 0 || data.length % 2 !== 0) {
        socket.close(1003, 'Expected binary PCM16 samples');
        return;
      }

      // Allow a short Wi-Fi burst while bounding input and acknowledgement rates.
      const now = performance.now();
      if (now - windowStart >= 1_000) {
        windowStart = now;
        windowBytes = 0;
        frames = 0;
      }
      windowBytes += data.length;
      frames += 1;
      if (windowBytes > 2 * bytesPerSecond || frames > 100) {
        socket.close(1008, 'Audio rate limit');
        return;
      }

      idle.refresh();
      totalBytes += data.length;
      socket.send(String(totalBytes));
    });
  }
}
