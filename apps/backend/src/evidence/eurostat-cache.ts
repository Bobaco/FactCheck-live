import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Database } from '../sessions/session-store.js';
import { eurostatQuery } from './eurostat.js';
import type { EurostatLookup, EurostatObservation, EurostatQuery } from './eurostat.js';

interface PendingLookup {
  result: Promise<EurostatObservation>;
  controller: AbortController;
  callers: number;
}

export class EurostatCache {
  private readonly pending = new Map<string, PendingLookup>();

  constructor(private readonly db: Kysely<Database>, private readonly request = fetch) {}

  async get(lookup: EurostatLookup, signal: AbortSignal): Promise<EurostatObservation> {
    signal.throwIfAborted();
    // The canonical URL contains the dataset and all dimensions, never the speaker's value.
    const query = eurostatQuery(lookup);
    const { url } = query.source;
    let pending = this.pending.get(url);
    if (!pending) {
      const controller = new AbortController();
      pending = { controller, result: this.load(query, controller.signal), callers: 0 };
      this.pending.set(url, pending);
    }

    // Cancel the shared request only when its last caller leaves.
    pending.callers++;
    const { result } = pending;
    try {
      return await new Promise<EurostatObservation>((resolve, reject) => {
        const cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
        result.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
      });
    } finally {
      if (--pending.callers === 0) {
        this.pending.delete(url);
        pending.controller.abort();
      }
    }
  }

  private async load(query: EurostatQuery, signal: AbortSignal): Promise<EurostatObservation> {
    const { source } = query;
    const fresh = () => this.db.selectFrom('eurostat_cache').selectAll()
      .where('url', '=', source.url)
      .where('retrieved_at', '>', sql<Date>`now() - interval '24 hours'`)
      .executeTakeFirst();

    let row = await fresh();
    if (!row) {
      // Do not hold a database connection while waiting for Eurostat.
      const observation = await query.fetch(signal, this.request);
      signal.throwIfAborted();
      const values = {
        value: observation.value, flags: observation.flags,
        updated_at: observation.updated, retrieved_at: sql<Date>`now()`,
      };
      // Eurostat's revision takes priority. Retrieval time only breaks ties.
      row = await this.db.insertInto('eurostat_cache').values({ url: source.url, ...values })
        .onConflict(c => c.column('url').doUpdateSet(values)
          .where(({ eb, refTuple }) => eb(
            refTuple('eurostat_cache.updated_at', 'eurostat_cache.retrieved_at'), '<=',
            refTuple('excluded.updated_at', 'excluded.retrieved_at'),
          )))
        .returningAll().executeTakeFirst() ?? await fresh();
      if (!row) throw new Error('Eurostat returned an older revision');
    }
    return {
      ...source, value: row.value, flags: row.flags, updated: row.updated_at, retrievedAt: row.retrieved_at,
    };
  }
}
