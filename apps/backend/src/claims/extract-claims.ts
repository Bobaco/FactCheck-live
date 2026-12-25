import { normalizeStatistic } from './statistics.js';
import type { Statistic } from './statistics.js';

export const routes = ['statistics', 'elections', 'government_documents'] as const;
type Route = typeof routes[number];

export interface Segment {
  id: string;
  text: string;
}

export interface ClaimSpan {
  start_segment_id: string;
  start_offset: number;
  end_offset: number;
  quote: string;
  route: Route;
  statistic: Statistic | null;
}

export type ExtractClaims = (context: string[], signal: AbortSignal) => Promise<unknown>;

function isRoute(value: unknown): value is Route {
  return routes.some(route => route === value);
}

const yearAbbreviation = /(?:^|[^\p{L}])г\.$/iu;

// Offsets use JS UTF-16 indices, end exclusive. Only the segment completing a
// claim owns it. Earlier finals supply context, never a second extraction target.
export function validateClaims(segments: Segment[], output: unknown): ClaimSpan[] {
  const latest = segments.at(-1);
  if (!latest || !output || typeof output !== 'object' || Object.keys(output).length !== 1 ||
      !('claims' in output) || !Array.isArray(output.claims) || output.claims.length > 8) {
    throw new Error('Invalid extraction output');
  }
  const text = segments.map(segment => segment.text).join(' ');
  const latestStart = text.length - latest.text.length;
  const claims: ClaimSpan[] = [];
  for (const item of output.claims as unknown[]) {
    if (!item || typeof item !== 'object' || Object.keys(item).length !== 3 ||
        !('quote' in item) || typeof item.quote !== 'string' || !item.quote.trim() ||
        item.quote.length > 1_000 || !('route' in item) || !isRoute(item.route) ||
        !('statistic' in item)) {
      throw new Error('Invalid claim');
    }
    const { quote, route } = item;
    const start = text.lastIndexOf(quote);
    const end = start + quote.length;
    if (start < 0 || end <= latestStart || quote.trim() !== quote ||
        text.indexOf(quote, Math.max(0, latestStart - quote.length + 1)) !== start) {
      throw new Error('Unverified or ambiguous claim span');
    }
    // Reject clipped words, numbers and a negation cut off immediately before the quote.
    const before = text.slice(0, start);
    const after = text.slice(end);
    if (/[\p{L}\p{N}]$/u.test(before) ||
        /(?:^|\s)(?:не|няма|нито)\s+$/iu.test(before) ||
        (/^\d/u.test(quote) && /(?:\d[.,]|[-−+])$/u.test(before)) ||
        (/\d$/u.test(quote) && /^\s+%/u.test(after)) ||
        /^[\p{L}\p{N}%]|^[.,]\d/u.test(after)) {
      throw new Error('Incomplete claim span');
    }
    // A clipped qualifier ("15% сред младежите") can change the population.
    const left = before.trimEnd();
    const right = after.trim();
    // The provider may leave the period in "г." just outside the quote.
    const ending = /^[.!]/u.test(right) ? quote + right[0] : quote;
    const candidate = normalizeStatistic(item.statistic, quote, left);
    const startsSentence = !left || (/[.!?]$/u.test(left) && (!yearAbbreviation.test(left) || candidate?.context));
    const endsSentence = !right || right === '.' || (/[.!]$/u.test(ending) && !yearAbbreviation.test(ending));
    const statistic = startsSentence && endsSentence && route === 'statistics' ? candidate : null;
    let offset = start;
    for (const segment of segments) {
      if (offset < segment.text.length) {
        if (!claims.some(c => c.quote === quote)) {
          claims.push({
            quote, route, statistic, start_segment_id: segment.id, start_offset: offset, end_offset: end - latestStart,
          });
        }
        break;
      }
      offset -= segment.text.length + 1;
    }
  }
  return claims;
}
