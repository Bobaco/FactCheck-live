import { isDeepStrictEqual } from 'node:util';
import type { EurostatObservation } from '../evidence/eurostat.js';
import type { EurostatCache } from '../evidence/eurostat-cache.js';
import type { ClaimSpan } from './extract-claims.js';
import { normalizeStatistic } from './statistics.js';

type Snapshot = Omit<EurostatObservation, 'updated' | 'retrievedAt'> & {
  updated: string;
  retrievedAt: string;
};

export interface Assessment {
  verdict: 'SUPPORTED' | 'REFUTED' | 'INSUFFICIENT_EVIDENCE';
  reason: 'exact_match' | 'rounded_match' | 'different_value' | 'unsupported_route' | 'no_exact_statistic' |
    'missing_value' | 'flagged_value';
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
  if (!statistic || !isDeepStrictEqual(normalizeStatistic(statistic.indicator, quote), statistic)) {
    return { verdict: 'INSUFFICIENT_EVIDENCE', reason: 'no_exact_statistic', evidence: null };
  }

  const { updated, retrievedAt, ...observation } = await cache.get(statistic, signal);
  const evidence = { ...observation, updated: updated.toISOString(), retrievedAt: retrievedAt.toISOString() };
  if (evidence.value === null) {
    return { verdict: 'INSUFFICIENT_EVIDENCE', reason: 'missing_value', evidence };
  }
  if (evidence.flags) {
    return { verdict: 'INSUFFICIENT_EVIDENCE', reason: 'flagged_value', evidence };
  }
  if (statistic.value === evidence.value) {
    return { verdict: 'SUPPORTED', reason: 'exact_match', evidence };
  }
  if (statistic.unit === 'percent') {
    // Only the rate can have decimals in a validated annual quote. JSON loses trailing zeros.
    const digits = /\d[.,](\d+)/u.exec(quote)?.[1].length ?? 0;
    const rounded = new Intl.NumberFormat('en', { maximumFractionDigits: digits });
    if (rounded.format(evidence.value) === rounded.format(statistic.value)) {
      return { verdict: 'SUPPORTED', reason: 'rounded_match', evidence };
    }
  }
  return { verdict: 'REFUTED', reason: 'different_value', evidence };
}
