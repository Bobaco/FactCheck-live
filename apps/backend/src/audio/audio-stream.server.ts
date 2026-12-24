import type { IncomingMessage } from 'node:http';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { SessionStore } from '../sessions/session-store.js';
import { SessionStreams } from '../sessions/session-streams.js';
import type { Recording } from '../sessions/session-store.js';
import { audioOwner, audioToken } from './audio-access.js';
import { openAzureSpeech } from './azure-speech.js';
import type { SpeechStream, TranscriptUpdate } from './azure-speech.js';

const bytesPerSecond = 16_000 * 2;
const maxDurationSeconds = 30 * 60;
const sessionIdPattern = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

/**
 * Development only. Upgrade /v1/audio with Authorization: Bearer <AUDIO_STREAM_TOKEN>.
 * Send 1–8,000 samples per binary frame (16 kHz mono, signed PCM16 LE, no WAV header).
 * A numeric text reply reports cumulative bytes received. No audio is stored.
 * X-Transcription: bg-BG opts into Azure. Interleaved JSON {kind: partial|final, text}
 * precedes or follows receipts. Send text "stop" to drain final results until "done".
 * With DATABASE_URL, pass X-Session-Id from POST /v1/sessions for transcription.
 * Finals are acknowledged after commit. POST /v1/sessions/:id/stop after "done".
 * One connection, 30 min maximum, 10 s idle timeout. Reconnecting resets the count.
 */
@Injectable()
export class AudioStreamServer implements OnApplicationBootstrap, OnModuleDestroy {
  private server?: WebSocketServer;

  constructor(
    @Inject(HttpAdapterHost) private readonly host: HttpAdapterHost,
    @Inject(SessionStreams) private readonly streams: SessionStreams,
    @Optional() @Inject(SessionStore) private readonly sessions?: SessionStore,
  ) {}

  onApplicationBootstrap() {
    if (!audioToken()) {
      if (process.env.NODE_ENV !== 'production' && process.env.AUDIO_STREAM_TOKEN) {
        Logger.warn('Audio disabled: AUDIO_STREAM_TOKEN must be 32 lowercase hexadecimal characters');
      }
      return;
    }

    const recordings = new WeakMap<IncomingMessage, Recording>();
    const server = new WebSocketServer({
      server: this.host.httpAdapter.getHttpServer(),
      path: '/v1/audio',
      maxPayload: bytesPerSecond / 2,
      verifyClient: ({ req }: { req: IncomingMessage }, done: (ok: boolean, code?: number) => void) => {
        const owner = audioOwner(req.headers.authorization);
        if (!owner) return done(false, 401);
        const id = req.headers['x-session-id'];
        const transcribe = req.headers['x-transcription'] === 'bg-BG';
        if (!transcribe || !this.sessions) return done(id === undefined, 400);
        if (typeof id !== 'string' || !sessionIdPattern.test(id)) return done(false, 400);
        if (server.clients.size) return done(false, 503);
        void this.streams.open(owner, id, recording => {
          if (!recording) return done(false, 404);
          recordings.set(req, recording);
          done(true);
        }).catch(() => done(false, 503));
      },
    });
    this.server = server;
    server.on('connection', (socket, request) => {
      socket.on('error', () => socket.terminate());
      if (server.clients.size > 1) {
        socket.close(1013, 'Audio stream already in use');
        return;
      }
      this.receiveAudio(socket, request.headers['x-transcription'] === 'bg-BG', recordings.get(request));
    });
  }

  onModuleDestroy() {
    for (const socket of this.server?.clients ?? []) socket.terminate();
    this.server?.close();
  }

  private receiveAudio(socket: WebSocket, transcribe: boolean, recording?: Recording) {
    let speech: SpeechStream | undefined;
    let ending = false;
    const writes = new AbortController();
    let backlog = 0;
    let writeFailed = false;
    const failed = () => socket.close(1011, 'Speech unavailable');
    // Only a successful WebSocket upgrade reaches this point.
    let pending = this.sessions && recording
      ? this.sessions.setInterrupted(recording, false).catch(() => { writeFailed = true; failed(); })
      : Promise.resolve();
    // Stop, disconnect and speech completion share one deadline, even if a query never replies.
    let draining: Promise<void> | undefined;
    const drain = () => draining ??= new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        writeFailed = true;
        writes.abort();
        failed();
        resolve();
      }, 5_000);
      void pending.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    // Keep transcript events ordered without blocking PCM receipts on PostgreSQL.
    const transcript = (update: TranscriptUpdate) => {
      if (writeFailed || socket.readyState !== socket.OPEN) return;
      if (backlog >= 64) return failed();
      backlog++;
      pending = pending.then(async () => {
        if (writeFailed) return;
        if (recording && this.sessions && update.kind === 'final') {
          if (!await this.sessions.append(recording, update, writes.signal)) return;
        }
        if (socket.readyState === socket.OPEN) {
          socket.send(JSON.stringify({ kind: update.kind, text: update.text }));
        }
      }).catch(() => {
        writeFailed = true;
        Logger.error(`Transcript write failed for stream ${recording?.streamId ?? 'transient'}`, AudioStreamServer.name);
        failed();
      }).finally(() => { backlog--; });
    };
    const complete = () => {
      if (socket.readyState !== socket.OPEN) return;
      socket.send('done');
      socket.close(1000);
    };
    const idle = setTimeout(() => socket.terminate(), 10_000);
    const deadline = setTimeout(() => socket.close(1000, 'Time limit'), maxDurationSeconds * 1_000);
    if (recording) {
      this.streams.attach(recording, () => {
        socket.close(1000, 'Session stopped');
        speech?.close();
        return drain();
      });
    }
    socket.once('close', () => {
      clearTimeout(idle);
      clearTimeout(deadline);
      speech?.close();
      if (recording) this.streams.disconnect(recording, drain());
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
            transcript,
            complete: () => {
              clearTimeout(idle);
              clearTimeout(deadline);
              void drain().then(() => {
                if (!writeFailed) complete();
              });
            },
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
