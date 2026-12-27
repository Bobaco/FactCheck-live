import { indicators } from '../claims/statistics.js';
import type { Statistic } from '../claims/statistics.js';

// Only the requested series and year matter for evidence. Never send the claim.
export type EurostatLookup = Pick<Statistic, 'indicator' | 'period' | 'year' | 'unit'> & { country: 'BG' };

export function eurostatQuery(lookup: EurostatLookup) {
  const definition = indicators.find(entry => entry.indicator === lookup.indicator);
  const { country, year, unit, period } = lookup;
  if (!definition || country !== 'BG' || definition.unit !== unit || definition.period !== period ||
      !Number.isInteger(year) || year < 1900 || year > 2099) {
    throw new Error('Unsupported Eurostat lookup');
  }
  const { eurostat } = definition;
  const dimensions = {
    freq: 'A', unit: eurostat.unit, sex: 'T', age: eurostat.age, geo: country, time: String(year),
  };
  const params = new URLSearchParams({ lang: 'en', ...dimensions });
  const url = 'https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/' + eurostat.dataset + '?' + params;
  const source = { publisher: 'Eurostat', dataset: eurostat.dataset, url, dimensions };
  return {
    source,
    fetch: (signal: AbortSignal, request = fetch) => fetchEurostat(source, signal, request),
  };
}

export type EurostatQuery = ReturnType<typeof eurostatQuery>;
type Source = EurostatQuery['source'];
export type EurostatObservation = Source & {
  value: number | null;
  flags: string | null;
  updated: Date;
  retrievedAt: Date;
};

function record(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

function invalid(): never {
  throw new Error('Invalid Eurostat observation');
}

// JSON-stat uses cell 0 for a single observation. Its sparse form omits missing cells.
function cell(input: unknown): unknown {
  if (!record(input) && !Array.isArray(input)) return invalid();
  if (Object.keys(input).some(key => key !== '0')) return invalid();
  return Object.values(input)[0] ?? null;
}

function parseObservation(input: unknown, source: Source): EurostatObservation {
  if (!record(input) || input.class !== 'dataset' || input.version !== '2.0' || input.source !== 'ESTAT' ||
      !record(input.extension) || input.extension.id !== source.dataset.toUpperCase() ||
      typeof input.updated !== 'string' || !/^\d{4}-\d{2}-\d{2}T/u.test(input.updated) ||
      !Number.isFinite(Date.parse(input.updated))) return invalid();

  // Dimension order differs across datasets. Check every ID and its one selected code.
  const { id, size, dimension } = input;
  const expected = Object.entries(source.dimensions);
  if (!Array.isArray(id) || !Array.isArray(size) || !record(dimension) ||
      id.length !== expected.length || size.length !== id.length ||
      Object.keys(dimension).length !== id.length) return invalid();

  let missingYear = false;
  for (const [name, code] of expected) {
    const position = id.indexOf(name);
    const axis = dimension[name];
    if (position < 0 || !record(axis) || !record(axis.category) || !record(axis.category.index)) return invalid();
    const index = axis.category.index;
    if (name === 'time' && size[position] === 0 && !Object.keys(index).length) {
      missingYear = true;
    } else if (size[position] !== 1 || Object.keys(index).length !== 1 || index[code] !== 0) {
      return invalid();
    }
  }

  const value = cell(input.value);
  const flags = input.status === undefined ? null : cell(input.status);
  if (flags !== null && (typeof flags !== 'string' || flags.length > 64)) return invalid();
  if (value !== null && (missingYear || typeof value !== 'number' || !Number.isFinite(value) || value < 0 ||
      (source.dimensions.unit === 'PC_ACT' ? value > 100 : !Number.isSafeInteger(value)))) return invalid();
  return { ...source, value, flags, updated: new Date(input.updated), retrievedAt: new Date() };
}

async function fetchEurostat(source: Source, signal: AbortSignal, request: typeof fetch): Promise<EurostatObservation> {
  signal.throwIfAborted();
  const response = await request(source.url, {
    redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
  });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error('Eurostat HTTP ' + response.status);
  }
  // Cap decoded bytes even for compressed or chunked responses.
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > 128 * 1024) {
      await reader.cancel();
      throw new Error('Eurostat response exceeds size limit');
    }
    chunks.push(value);
  }
  return parseObservation(JSON.parse(Buffer.concat(chunks).toString('utf8')), source);
}
