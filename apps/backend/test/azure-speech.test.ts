import sdk from 'microsoft-cognitiveservices-speech-sdk';
import { afterEach, expect, test, vi } from 'vitest';
import { openAzureSpeech } from '../src/audio/azure-speech.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

test('real SDK push stream completes exactly once after EOF without contacting Azure', () => {
  vi.stubEnv('AZURE_SPEECH_KEY', 'offline');
  vi.stubEnv('AZURE_SPEECH_REGION', 'westeurope');
  const start = vi.spyOn(sdk.SpeechRecognizer.prototype, 'startContinuousRecognitionAsync')
    .mockImplementation(ready => ready?.());
  const events = { transcript: vi.fn(), complete: vi.fn(), failed: vi.fn() };
  const speech = openAzureSpeech(events);
  const recognizer = start.mock.contexts[0];
  try {
    if (!(recognizer instanceof sdk.SpeechRecognizer)) throw new Error('Recognizer did not start');
    speech.write(Buffer.alloc(3200));
    speech.finish();
    expect(events.complete).not.toHaveBeenCalled();
    recognizer.sessionStopped(recognizer, new sdk.SessionEventArgs('offline'));
    speech.close();
    expect(events.complete).toHaveBeenCalledOnce();
    expect(events.failed).not.toHaveBeenCalled();
  } finally {
    speech.close();
  }
});
