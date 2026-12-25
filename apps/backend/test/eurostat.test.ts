import { expect, test, vi } from 'vitest';
import { eurostatQuery } from '../src/evidence/eurostat.js';
import { lookup } from '../src/evidence/lookup.js';
import { dataset, population, unemployment } from './eurostat-fixture.js';

const signal = new AbortController().signal;
const base = 'https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/';

test('lookup distinguishes CLI configuration from backend migration prerequisites', async () => {
  await expect(lookup(['population', '2024'], undefined)).rejects.toThrow(
    /DATABASE_URL.*migrations.*non-production.*AUDIO_STREAM_TOKEN/u,
  );
});

test('lookup keeps the database failure as the cause of a safe error', async () => {
  await expect(lookup(['population', '2024'], 'postgresql://127.0.0.1:invalid/db')).rejects.toMatchObject({
    message: 'Eurostat lookup failed. Check connectivity, database configuration and migrations.',
    cause: expect.objectContaining({ code: 'ERR_INVALID_URL' }),
  });
});

test.each([
  [unemployment, 'une_rt_a', 'PC_ACT', 'Y15-74', 4.5],
  [population, 'demo_pjan', 'NR', 'TOTAL', 6500000],
] as const)('requests one public data point for %s and preserves its provenance', async (series, code, unit, age, value) => {
  const request = vi.fn<typeof fetch>(async () => Response.json({ ...dataset(series), status: { 0: 'bp' } }));
  const input = { ...series, quote: 'private', value: 15 };
  const result = await eurostatQuery(input).fetch(signal, request);
  const url = base + code + '?lang=en&freq=A&unit=' + unit + '&sex=T&age=' + age + '&geo=BG&time=2024';
  expect(request).toHaveBeenCalledWith(url, { signal: expect.any(AbortSignal), redirect: 'error' });
  expect(result).toEqual({
    publisher: 'Eurostat', url, dataset: code, value, flags: 'bp',
    dimensions: { freq: 'A', unit, age, sex: 'T', geo: 'BG', time: '2024' },
    updated: new Date('2025-03-01T09:00:00Z'), retrievedAt: expect.any(Date),
  });
});

test('rejects unsupported lookups and cancellation before making a request', async () => {
  const request = vi.fn<typeof fetch>();
  for (const lookup of [{ ...unemployment, year: 2024.5 }, { ...population, unit: unemployment.unit },
    { ...population, period: unemployment.period }]) {
    expect(() => eurostatQuery(lookup)).toThrow('Unsupported');
  }
  await expect(eurostatQuery(population).fetch(AbortSignal.abort(), request)).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
});

function read(body: unknown) {
  return eurostatQuery(unemployment).fetch(signal, async () => Response.json(body));
}

test('distinguishes zero, a missing cell, and a year outside the series', async () => {
  await expect(read({ ...dataset(), value: [0] })).resolves.toMatchObject({ value: 0, flags: null });
  await expect(read({ ...dataset(), value: {}, status: { 0: 'c' } })).resolves.toMatchObject({ value: null, flags: 'c' });
  const sparse = dataset();
  sparse.size[5] = 0;
  sparse.dimension.time.category.index = {};
  await expect(read({ ...sparse, value: {} })).resolves.toMatchObject({ value: null });
  await expect(read(sparse)).rejects.toThrow('Invalid');
});

test.each([
  { source: 'other' }, { extension: { id: 'DEMO_PJAN' } }, { updated: 'invalid' },
  { size: [1, 1, 1, 1, 1, 2] }, { id: ['freq', 'age', 'unit', 'sex', 'geo', 'geo'] },
  { value: { 0: '4.5' } }, { value: [4, 5] }, { value: { 0: 101 } }, { status: { 0: 1 } },
])('rejects malformed or inapplicable observations %#', async patch => {
  await expect(read({ ...dataset(), ...patch })).rejects.toThrow('Invalid');
});

test.each(['age', 'unit', 'geo', 'time', 'sex', 'freq'])('rejects a different %s', async key => {
  const body = dataset();
  body.dimension[key].category.index = { wrong: 0 };
  await expect(read(body)).rejects.toThrow('Invalid');
});

test('rejects a fractional population', async () => {
  const body = { ...dataset(population), value: { 0: 123.45 } };
  await expect(eurostatQuery(population).fetch(signal, async () => Response.json(body))).rejects.toThrow('Invalid');
});

test('does not interpret service errors or oversized responses as missing data', async () => {
  for (const response of [new Response(null, { status: 429 }), new Response('{}', { status: 202 }),
    new Response('bad json'), new Response(' '.repeat(128 * 1024) + JSON.stringify(dataset()))]) {
    await expect(eurostatQuery(unemployment).fetch(signal, async () => response)).rejects.toThrow();
  }
});
