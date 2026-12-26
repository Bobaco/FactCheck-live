import { expect, test, vi } from 'vitest';
import { validateClaims } from '../src/claims/extract-claims.js';
import { verifyClaim } from '../src/claims/verify-claim.js';
import { eurostatQuery } from '../src/evidence/eurostat.js';
import { dataset, population, proposedPopulation, proposedRate, unemployment } from './eurostat-fixture.js';

const signal = new AbortController().signal;
const rate = 'През 2024 г. безработицата в България е 4,5%.';
const people = 'Към 1 януари 2024 г. населението на България е 6 500 000 души.';

function extract(quote: string, statistic: ReturnType<typeof proposedRate> | null, route = 'statistics') {
  const [claim] = validateClaims([{ id: 'one', text: quote }], { claims: [{ route, quote, statistic }] });
  return claim;
}

function rateProposal(text: string) {
  const value = Number(/\d+(?:[.,]\d+)?/u.exec(text)?.[0].replace(',', '.'));
  return proposedRate(value, 2024, /^\D/u.test(text));
}

test.each([
  [rate, proposedRate(4.5), unemployment, 'SUPPORTED'],
  [rate.replace('4,5', '4,6'), proposedRate(4.6), unemployment, 'REFUTED'],
  [people, proposedPopulation(6500000), population, 'SUPPORTED'],
  [people.replace('000 души', '001 души'), proposedPopulation(6500001), population, 'REFUTED'],
] as const)('compares exact values in the selected series: %s', async (quote, proposal, series, verdict) => {
  const observation = await eurostatQuery(series).fetch(signal, async () => Response.json(dataset(series)));
  const get = vi.fn(async () => observation);
  const claim = extract(quote, proposal);
  const result = await verifyClaim(claim, { get }, signal);
  expect(get).toHaveBeenCalledWith(series, signal);
  expect(result).toEqual({ verdict, reason: verdict === 'SUPPORTED' ? 'exact_match' : 'different_value',
    evidence: { ...observation, updated: observation.updated.toISOString(), retrievedAt: observation.retrievedAt.toISOString() },
  });
});

test.each([
  ['4%', 4.2, 'SUPPORTED', 'rounded_match'],
  ['4 процента', 3.8, 'SUPPORTED', 'rounded_match'],
  ['4,0%', 4.2, 'REFUTED', 'different_value'],
  ['4.0 на сто', 4.04, 'SUPPORTED', 'rounded_match'],
  ['4,00%', 4.04, 'REFUTED', 'different_value'],
  ['4%', 4.5, 'REFUTED', 'different_value'],
  ['5%', 4.5, 'SUPPORTED', 'rounded_match'],
  ['4,6%', 4.55, 'SUPPORTED', 'rounded_match'],
  ['4,01%', 4.005, 'SUPPORTED', 'rounded_match'],
  ['4,0%', 4, 'SUPPORTED', 'exact_match'],
] as const)('checks %s at the quoted precision against %s', async (text, value, verdict, reason) => {
  const claim = extract(rate.replace('4,5%', text), rateProposal(text));
  const get = () => eurostatQuery(unemployment).fetch(signal, async () => Response.json({
    ...dataset(), value: { 0: value },
  }));
  await expect(verifyClaim(claim, { get }, signal)).resolves.toMatchObject({ verdict, reason, evidence: { value } });
});

test.each([
  ['4,5%', 'SUPPORTED', 'exact_match'],
  ['около 5%', 'SUPPORTED', 'approximate_match'],
  ['15%', 'REFUTED', 'different_value'],
] as const)('uses a single year with a series break and preserves the warning for %s', async (text, verdict, reason) => {
  const claim = extract(rate.replace('4,5%', text), rateProposal(text));
  const get = () => eurostatQuery(unemployment).fetch(signal, async () => Response.json({
    ...dataset(), status: { 0: 'b' },
  }));
  await expect(verifyClaim(claim, { get }, signal)).resolves.toMatchObject({
    verdict, reason, evidence: { value: 4.5, flags: 'b' },
  });
});

test.each([
  [null, null, 'missing_value'],
  [null, 'b', 'missing_value'],
  [4.5, 'bp', 'flagged_value'],
  [4.5, 'pb', 'flagged_value'],
  [4.5, 'B', 'flagged_value'],
  [4.5, 'p', 'flagged_value'],
  [6, 'u', 'flagged_value'],
  [6, 'unknown', 'flagged_value'],
] as const)('abstains and preserves the observation for %s with flags %s', async (value, flags, reason) => {
  const observation = await eurostatQuery(unemployment).fetch(signal, async () => Response.json(dataset()));
  const get = async () => ({ ...observation, value, flags });
  await expect(verifyClaim(extract(rate, proposedRate(4.5)), { get }, signal)).resolves.toMatchObject({
    verdict: 'INSUFFICIENT_EVIDENCE', reason, evidence: { value, flags },
  });
});

test.each([
  ['около 4%', 4.2, 'SUPPORTED', 'approximate_match'],
  ['приблизително 4,2%', 4.2, 'SUPPORTED', 'approximate_match'],
  ['около 8.9%', 4.2, 'INSUFFICIENT_EVIDENCE', 'approximate_difference'],
  ['горе-долу 4.0 процента', 4.2, 'INSUFFICIENT_EVIDENCE', 'approximate_difference'],
] as const)('compares %s with %s and keeps the original evidence', async (text, value, verdict, reason) => {
  const claim = extract(rate.replace('4,5%', text), rateProposal(text));
  const get = () => eurostatQuery(unemployment).fetch(signal, async () => Response.json({
    ...dataset(), value: { 0: value },
  }));
  expect(claim.statistic?.approximate).toBe(true);
  await expect(verifyClaim(claim, { get }, signal)).resolves.toMatchObject({ verdict, reason, evidence: { value } });
});

test('a transcription glitch at the verb never permits a decisive result', async () => {
  const quote = 'През 2020 и четвърта безработицата в България. На се равнява на около 8.9%.';
  const get = () => eurostatQuery(unemployment).fetch(signal, async () => Response.json(dataset()));
  await expect(verifyClaim(extract(quote, proposedRate(8.9, 2024, true)), { get }, signal)).resolves.toMatchObject({
    verdict: 'INSUFFICIENT_EVIDENCE', reason: 'uncertain_wording', evidence: { value: 4.5 },
  });
});

test.each([
  extract(rate, null),
  extract(rate.replace('е 4', 'не е 4'), proposedRate(4.5)),
  extract(rate.replace('е 4', 'не е около 4'), proposedRate(4.5)),
  extract(rate.replace('4,5%', '4,5% спрямо 5% през 2023 г.'), proposedRate(4.5)),
  extract(rate.replace('2024', '2023 и 2024'), proposedRate(4.5)),
  extract(rate.replace('2024', '2, 20 и нещо'), proposedRate(4.5)),
  { ...extract(rate, proposedRate(4.5)), quote: rate.replace('2024', '2023') },
  extract('Партия А спечели 20 места.', null, 'elections'),
])('does not query Eurostat for an inapplicable claim: $quote', async claim => {
  const get = vi.fn();
  await expect(verifyClaim(claim, { get }, signal)).resolves.toMatchObject({
    verdict: 'INSUFFICIENT_EVIDENCE', evidence: null,
  });
  expect(get).not.toHaveBeenCalled();
});
