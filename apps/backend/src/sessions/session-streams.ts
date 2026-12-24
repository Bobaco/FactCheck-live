import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { SessionStore } from './session-store.js';
import type { Recording } from './session-store.js';

// The development server accepts a single audio connection. Order its handshakes,
// disconnects and REST stops, never individual audio frames, against each other.
@Injectable()
export class SessionStreams {
  private transition = Promise.resolve();
  private active?: { recording: Recording; halt: () => Promise<void> };

  constructor(@Optional() @Inject(SessionStore) private readonly store?: SessionStore) {}

  private serialize<T>(operation: () => Promise<T>) {
    const result = this.transition.then(operation);
    this.transition = result.then(() => {}, () => {});
    return result;
  }

  open(owner: string, id: string, accept: (recording?: Recording) => void) {
    return this.serialize(async () => {
      if (this.active) return accept();
      const recording = await this.store?.openStream(owner, id.toLowerCase());
      accept(recording);
    });
  }

  attach(recording: Recording, halt: () => Promise<void>) {
    this.active = { recording, halt };
  }

  disconnect(recording: Recording, pending: Promise<void>) {
    void this.serialize(async () => {
      if (this.active?.recording !== recording) return;
      this.active = undefined;
      await pending;
      await this.store?.setInterrupted(recording, true);
    }).catch(() => Logger.error(`Could not mark interrupted stream ${recording.streamId}`));
  }

  stop(owner: string, id: string) {
    return this.serialize(async () => {
      const active = this.active;
      if (active?.recording.owner === owner && active.recording.sessionId === id.toLowerCase()) {
        await active.halt();
      }
      return this.store?.stop(owner, id);
    });
  }
}
