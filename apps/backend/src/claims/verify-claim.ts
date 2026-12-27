import { isDeepStrictEqual } from 'node:util';
import type { EurostatObservation } from '../evidence/eurostat.js';
import type { EurostatCache } from '../evidence/eurostat-cache.js';
import type { ClaimSpan } from './extract-claims.js';
import { normalizeStatistic } from './statistics.js';

type Snapshot = Omit<EurostatObservation, 'updated' | 'retrievedAt'> & {
  updated: string;
  retrievedAt: string;
};

export const assessmentReasons = [
  'exact_match', 'rounded_match', 'different_value', 'unsupported_route', 'no_exact_statistic',
  'missing_value', 'flagged_value', 'missing_country', 'uncertain_wording',
  'approximate_match', 'approximate_difference',
] as const;

export interface Assessment {
  verdict: 'SUPPORTED' | 'REFUTED' | 'INSUFFICIENT_EVIDENCE';
  reason: typeof assessmentReasons[number];
  evidence: Snapshot | null;
}

export async function verifyClaim(
  { route, quote, statistic }: Pick<ClaimSpan, 'route' | 'quote' | 'statistic'>,
  cache: Pick<EurostatCache, 'get'>,
  signal: AbortSignal,
): Promise<Assessment> {
  if (route !== 'statistics') {
    return { verdict: 'INSUFFICIENT_EVIDENCE', reason: 'unsupported_route', evidence: null };
  }
  // Never infer a missing statistic from a quote that failed the original context checks.
  if (!statistic || !isDeepStrictEqual(normalizeStatistic(statistic.indicator, quote, statistic.context), statistic)) {
    return { verdict: 'INSUFFICIENT_EVIDENCE', reason: 'no_exact_statistic', evidence: null };
  }

  const { indicator, period, year, unit } = statistic;
  const { updated, retrievedAt, ...observation } = await cache.get({ indicator, period, year, unit, country: 'BG' }, signal);
  const evidence = { ...observation, updated: updated.toISOString(), retrievedAt: retrievedAt.toISOString() };
  if (!statistic.country) {
    return { verdict: 'INSUFFICIENT_EVIDENCE', reason: 'missing_country', evidence };
  }
  if (statistic.uncertainWording) {
    return { verdict: 'INSUFFICIENT_EVIDENCE', reason: 'uncertain_wording', evidence };
  }
  if (evidence.value === null) {
    return { verdict: 'INSUFFICIENT_EVIDENCE', reason: 'missing_value', evidence };
  }
  // Both supported periods describe one observation. A break does not establish
  // comparability across years, and combined flags still require abstention.
  const singlePeriodBreak = evidence.flags === 'b' && (period === 'annual' || period === 'january_1');
  if (evidence.flags && !singlePeriodBreak) {
    return { verdict: 'INSUFFICIENT_EVIDENCE', reason: 'flagged_value', evidence };
  }
  const exact = statistic.value === evidence.value;
  let matches = exact;
  if (!exact && statistic.unit === 'percent') {
    // Only the rate can have decimals in a validated annual quote. JSON loses trailing zeros.
    const digits = /\d[.,](\d+)/u.exec(quote)?.[1].length ?? 0;
    const rounded = new Intl.NumberFormat('en', { maximumFractionDigits: digits });
    matches = rounded.format(evidence.value) === rounded.format(statistic.value);
  }
  if (statistic.approximate) {
    return matches
      ? { verdict: 'SUPPORTED', reason: 'approximate_match', evidence }
      : { verdict: 'INSUFFICIENT_EVIDENCE', reason: 'approximate_difference', evidence };
  }
  if (matches) {
    return { verdict: 'SUPPORTED', reason: exact ? 'exact_match' : 'rounded_match', evidence };
  }
  return { verdict: 'REFUTED', reason: 'different_value', evidence };
}
