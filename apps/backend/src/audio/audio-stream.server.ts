import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { openAzureSpeech } from './azure-speech.js';
import type { SpeechStream } from './azure-speech.js';

const bytesPerSecond = 16_000 * 2;
const maxDurationSeconds = 30 * 60;

/**
 * Development only. Upgrade /v1/audio with Authorization: Bearer <AUDIO_STREAM_TOKEN>.
 * Send 1–8,000 samples per binary frame (16 kHz mono, signed PCM16 LE, no WAV header).
 * A numeric text reply reports cumulative bytes received. No audio is stored.
 * X-Transcription: bg-BG opts into Azure. Interleaved JSON {kind: partial|final, text}
 * precedes or follows receipts. Send text "stop" to drain final results until "done".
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
    server.on('connection', (socket, request) => {
      socket.on('error', () => socket.terminate());
      if (server.clients.size > 1) {
        socket.close(1013, 'Audio stream already in use');
        return;
      }
      this.receiveAudio(socket, request.headers['x-transcription'] === 'bg-BG');
    });
  }

  onModuleDestroy() {
    for (const socket of this.server?.clients ?? []) socket.terminate();
    this.server?.close();
  }

  private receiveAudio(socket: WebSocket, transcribe: boolean) {
    let speech: SpeechStream | undefined;
    let ending = false;
    const failed = () => socket.close(1011, 'Speech unavailable');
    const complete = () => {
      if (socket.readyState !== socket.OPEN) return;
      socket.send('done');
      socket.close(1000);
    };
    const idle = setTimeout(() => socket.terminate(), 10_000);
    const deadline = setTimeout(() => socket.close(1000, 'Time limit'), maxDurationSeconds * 1_000);
    socket.once('close', () => {
      clearTimeout(idle);
      clearTimeout(deadline);
      speech?.close();
    });

    let totalBytes = 0;
    let windowStart = performance.now();
    let windowBytes = 0;
    let frames = 0;
    socket.on('message', (data, binary) => {
      if (socket.readyState !== socket.OPEN) return;
      if (ending) {
        socket.close(1008, 'Stream already ended');
        return;
      }
      if (transcribe && !binary && data.toString() === 'stop') {
        ending = true;
        idle.refresh();
        if (speech) speech.finish();
        else complete();
        return;
      }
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
      if (transcribe) {
        if (totalBytes > bytesPerSecond * maxDurationSeconds) {
          socket.close(1008, 'Audio duration limit');
          return;
        }
        try {
          speech ??= openAzureSpeech({
            transcript(kind, text) {
              if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ kind, text }));
            },
            complete,
            failed,
          });
          speech.write(data);
        } catch {
          failed();
          return;
        }
      }
      if (socket.readyState !== socket.OPEN) return;
      socket.send(String(totalBytes));
    });
  }
}
