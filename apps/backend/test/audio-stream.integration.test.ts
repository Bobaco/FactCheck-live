import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterEach, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { AppModule } from '../src/app.module.js';

// Exercise the real transport and adapter, replacing only Microsoft's network SDK.
const speech = vi.hoisted(() => ({
  config: { speechRecognitionLanguage: '' },
  format: vi.fn(),
  write: vi.fn(),
  eof: vi.fn(),
  close: vi.fn(),
  partial: vi.fn<(text: string) => void>(),
  final: vi.fn<(text: string) => void>(),
  stopped: () => {},
  cancel: () => {},
}));

vi.mock('microsoft-cognitiveservices-speech-sdk', () => ({
  default: {
    SpeechConfig: { fromSubscription: () => speech.config },
    AudioStreamFormat: { getWaveFormatPCM: speech.format },
    AudioInputStream: { createPushStream: () => ({ write: speech.write, close: speech.eof }) },
    AudioConfig: { fromStreamInput: () => ({ close: vi.fn() }) },
    ResultReason: { RecognizedSpeech: 3 },
    CancellationReason: { EndOfStream: 1 },
    SpeechRecognizer: class {
      recognizing = vi.fn();
      recognized = vi.fn();
      canceled = vi.fn();
      sessionStopped = vi.fn();
      close = speech.close;
      startContinuousRecognitionAsync(ready: () => void) {
        speech.partial.mockImplementation(text => this.recognizing(this, { result: { text } }));
        speech.final.mockImplementation(text => this.recognized(this, { result: { text, reason: 3 } }));
        speech.cancel = () => this.canceled(this, { reason: 0, errorDetails: 'private' });
        speech.stopped = () => {
          this.canceled(this, { reason: 1 });
          this.sessionStopped();
        };
        ready();
      }
    },
  },
}));

const token = randomBytes(16).toString('hex');
let app: INestApplication | undefined;

async function start(secret = token, environment = 'test') {
  vi.stubEnv('AUDIO_STREAM_TOKEN', secret);
  vi.stubEnv('NODE_ENV', environment);
  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const url = new URL('/v1/audio', await app.getUrl());
  url.protocol = 'ws:';
  return url;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await app?.close();
  app = undefined;
  vi.clearAllMocks();
});

function connect(url: URL, secret = token) {
  return new WebSocket(url, { headers: { Authorization: `Bearer ${secret}` } });
}

test('acknowledges cumulative PCM bytes in order and starts fresh after reconnect', async () => {
  vi.stubEnv('AZURE_SPEECH_KEY', 'test');
  vi.stubEnv('AZURE_SPEECH_REGION', 'westeurope');
  const url = await start();
  for (let attempt = 0; attempt < 2; attempt++) {
    const client = connect(url);
    await once(client, 'open');
    let total = 0;
    for (const size of [3200, 1600]) {
      const reply = once(client, 'message');
      client.send(Buffer.alloc(size));
      total += size;
      expect(await reply).toEqual([Buffer.from(String(total)), false]);
    }
    client.close();
    await once(client, 'close');
  }
  expect(speech.write).not.toHaveBeenCalled();
});

async function openSpeech(key = 'test') {
  vi.stubEnv('AZURE_SPEECH_KEY', key);
  vi.stubEnv('AZURE_SPEECH_REGION', 'westeurope');
  const client = new WebSocket(await start(), {
    headers: { Authorization: `Bearer ${token}`, 'X-Transcription': 'bg-BG' },
  });
  await once(client, 'open');
  return client;
}

test('streams exact PCM and drains the last Bulgarian phrase after stop', async () => {
  const client = await openSpeech();
  const messages: string[] = [];
  client.on('message', data => messages.push(data.toString()));
  const pcm = Buffer.from([1, 0, 0, 128]);
  client.send(pcm);
  await once(client, 'message');
  expect(speech.config.speechRecognitionLanguage).toBe('bg-BG');
  expect(speech.format).toHaveBeenCalledWith(16000, 16, 1);
  expect(speech.write).toHaveBeenCalledWith(Uint8Array.from(pcm).buffer);
  speech.partial('Не е');
  client.send('stop');
  await vi.waitFor(() => expect(speech.eof).toHaveBeenCalledOnce());
  expect(speech.close).not.toHaveBeenCalled();
  speech.final('Не е 15%.');
  speech.stopped();
  expect((await once(client, 'close'))[0]).toBe(1000);
  expect(messages).toEqual([
    '4', JSON.stringify({ kind: 'partial', text: 'Не е' }),
    JSON.stringify({ kind: 'final', text: 'Не е 15%.' }), 'done',
  ]);
  expect(speech.close).toHaveBeenCalledOnce();
});

test('fails explicitly without Azure credentials', async () => {
  const client = await openSpeech('');
  client.send(Buffer.alloc(2));
  expect((await once(client, 'close'))[0]).toBe(1011);
  expect(speech.write).not.toHaveBeenCalled();
});

test('provider cancellation closes the stream without exposing error details', async () => {
  const client = await openSpeech();
  client.send(Buffer.alloc(2));
  await once(client, 'message');
  speech.cancel();
  expect(await once(client, 'close')).toEqual([1011, Buffer.from('Speech unavailable')]);
  expect(speech.close).toHaveBeenCalledOnce();
});

test('disconnect releases the audio stream and recognizer', async () => {
  const client = await openSpeech();
  client.send(Buffer.alloc(2));
  await once(client, 'message');
  client.terminate();
  await vi.waitFor(() => expect(speech.close).toHaveBeenCalledOnce());
  expect(speech.eof).toHaveBeenCalledOnce();
});

test('rejects invalid credentials before accepting audio', async () => {
  const url = await start();
  await expect(once(new WebSocket(url), 'open')).rejects.toThrow('401');
  await expect(once(connect(url, randomBytes(16).toString('hex')), 'open')).rejects.toThrow('401');
});

test.each([['', 'test'], ['bad', 'test'], [token, 'production']])(
  'keeps the transport disabled for configuration %#',
  async (secret, environment) => {
    const url = await start(secret, environment);
    await expect(once(connect(url), 'open')).rejects.toThrow();
    expect((await fetch(new URL('/health', await app?.getUrl()))).status).toBe(200);
  },
);

test.each([
  { data: 'text', code: 1003 },
  { data: Buffer.alloc(0), code: 1003 },
  { data: Buffer.alloc(3), code: 1003 },
  { data: Buffer.alloc(16002), code: 1009 },
])('rejects malformed or oversized frames %#', async ({ data, code }) => {
  const client = connect(await start());
  await once(client, 'open');
  client.send(data);
  const [closed] = await once(client, 'close');
  expect(closed).toBe(code);
});

test('bounds concurrent streams and closes a burst above the audio budget', async () => {
  const url = await start();
  const client = connect(url);
  await once(client, 'open');
  const [busy] = await once(connect(url), 'close');
  expect(busy).toBe(1013);
  const closed = once(client, 'close');
  for (let i = 0; i < 5; i++) client.send(Buffer.alloc(16000));
  expect((await closed)[0]).toBe(1008);
});
