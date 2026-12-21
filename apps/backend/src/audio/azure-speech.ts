import sdk from 'microsoft-cognitiveservices-speech-sdk';

export interface SpeechStream {
  write(pcm: Buffer): void;
  finish(): void;
  close(): void;
}

export interface FinalPhrase {
  kind: 'final';
  text: string;
  offsetTicks: number;
  durationTicks: number;
}

export type TranscriptUpdate = { kind: 'partial'; text: string } | FinalPhrase;

interface SpeechEvents {
  transcript(update: TranscriptUpdate): void;
  complete(): void;
  failed(): void;
}

export function openAzureSpeech(events: SpeechEvents): SpeechStream {
  const key = process.env.AZURE_SPEECH_KEY?.trim();
  const region = process.env.AZURE_SPEECH_REGION?.trim();
  if (!key || !region || !/^[a-z0-9]{2,40}$/.test(region)) {
    throw new Error('Azure Speech is not configured');
  }

  const config = sdk.SpeechConfig.fromSubscription(key, region);
  config.speechRecognitionLanguage = 'bg-BG';
  const format = sdk.AudioStreamFormat.getWaveFormatPCM(16_000, 16, 1);
  const input = sdk.AudioInputStream.createPushStream(format);
  const audio = sdk.AudioConfig.fromStreamInput(input);
  let recognizer: sdk.SpeechRecognizer;
  try {
    recognizer = new sdk.SpeechRecognizer(config, audio);
  } catch (error) {
    input.close();
    throw error;
  }

  let ending = false;
  let closed = false;
  const startup = setTimeout(fail, 10_000);
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(startup);
    // AudioConfig wraps this push stream. Close the stream only once.
    if (!ending) input.close();
    recognizer.close();
  }
  function fail() {
    if (closed) return;
    close();
    events.failed();
  }
  function emit(update: TranscriptUpdate) {
    if (closed) return;
    const { text } = update;
    if (typeof text !== 'string' || text.includes('\0') || Buffer.byteLength(text) > 8192) return fail();
    if (!text.trim()) return;
    if (update.kind === 'final') {
      const { offsetTicks, durationTicks } = update;
      if (!Number.isSafeInteger(offsetTicks) || offsetTicks < 0 ||
          !Number.isSafeInteger(durationTicks) || durationTicks <= 0 ||
          !Number.isSafeInteger(offsetTicks + durationTicks)) return fail();
    }
    events.transcript(update);
  }

  recognizer.recognizing = (_, { result }) => emit({ kind: 'partial', text: result.text });
  recognizer.recognized = (_, { result }) => {
    if (result.reason === sdk.ResultReason.RecognizedSpeech) {
      emit({ kind: 'final', text: result.text, offsetTicks: result.offset, durationTicks: result.duration });
    } else if (result.reason === sdk.ResultReason.NoMatch && !closed) {
      events.transcript({ kind: 'partial', text: '' });
    }
  };
  recognizer.canceled = (_, event) => {
    if (!ending || event.reason !== sdk.CancellationReason.EndOfStream) fail();
  };
  recognizer.sessionStopped = () => {
    if (closed) return;
    if (!ending) return fail();
    close();
    events.complete();
  };
  try {
    recognizer.startContinuousRecognitionAsync(() => clearTimeout(startup), fail);
  } catch (error) {
    close();
    throw error;
  }
  return {
    write(pcm) {
      if (!closed && !ending) input.write(Uint8Array.from(pcm).buffer);
    },
    finish() {
      if (closed || ending) return;
      ending = true;
      // Signal EOF and wait for the last phrase before disposing the recognizer.
      try {
        input.close();
      } catch {
        fail();
      }
    },
    close,
  };
}
