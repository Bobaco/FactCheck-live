import sdk from 'microsoft-cognitiveservices-speech-sdk';

export interface SpeechStream {
  write(pcm: Buffer): void;
  finish(): void;
  close(): void;
}

interface SpeechEvents {
  transcript(kind: 'partial' | 'final', text: string): void;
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
  function emit(kind: 'partial' | 'final', text: string) {
    if (closed) return;
    if (typeof text !== 'string' || Buffer.byteLength(text) > 8192) return fail();
    if (text.trim()) events.transcript(kind, text);
  }

  recognizer.recognizing = (_, { result }) => emit('partial', result.text);
  recognizer.recognized = (_, { result }) => {
    if (result.reason === sdk.ResultReason.RecognizedSpeech) emit('final', result.text);
    else if (result.reason === sdk.ResultReason.NoMatch && !closed) events.transcript('partial', '');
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
