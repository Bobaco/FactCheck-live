import { indicators, isIntroduction, normalizeStatistic, recoverSplitYear } from './statistics.js';
import type { Statistic } from './statistics.js';

export class PermanentExtractionError extends Error {}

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

// Formatting may vary. Keep numbers atomic and resolve all offsets against the source.
function tokens(text: string) {
  return Array.from(text.matchAll(/\d+(?:[.,]\d+)*|[\p{L}\p{M}]+|[^\s,.]/gu), match => ({
    value: match[0].toLowerCase().replace(',', '.'),
    start: match.index, end: match.index + match[0].length,
  }));
}

function locate(source: ReturnType<typeof tokens>, text: string, quote: string, latestStart: number) {
  const words = tokens(quote);
  if (!words.length) return;
  let found;
  for (let i = 0; i <= source.length - words.length; i++) {
    if (source[i].value !== words[0].value || !words.every((word, j) => word.value === source[i + j].value)) continue;
    const last = i + words.length - 1;
    if (source[last].end <= latestStart) continue;
    if (found) return; // Ambiguous even if one of the occurrences has different casing.
    let end = source[last].end;
    if (quote.trimEnd().endsWith('.') && text[end] === '.') end++;
    found = { start: source[i].start, end };
  }
  return found;
}

// Offsets use JS UTF-16 indices, end exclusive. Only the segment completing a
// claim owns it. Earlier finals supply context, never a second extraction target.
export function validateClaims(segments: Segment[], output: unknown,
                               rejected?: (reason: string) => void): ClaimSpan[] {
  const latest = segments.at(-1);
  if (!latest || !output || typeof output !== 'object' || Object.keys(output).length !== 1 ||
      !('claims' in output) || !Array.isArray(output.claims) || output.claims.length > 8) {
    throw new PermanentExtractionError('invalid_claim_output');
  }
  const text = segments.map(segment => segment.text).join(' ');
  const source = tokens(text);
  const latestStart = text.length - latest.text.length;
  const claims: ClaimSpan[] = [];
  let failure: PermanentExtractionError | undefined;
  for (const item of output.claims as unknown[]) {
    try {
      accept(item);
    } catch (error) {
      if (!(error instanceof PermanentExtractionError)) throw error;
      rejected?.(error.message);
      failure = error;
    }
  }
  if (!claims.length && failure) throw failure;
  return claims;

  function accept(item: unknown) {
    if (!item || typeof item !== 'object' || Object.keys(item).length !== 3 ||
        !('quote' in item) || typeof item.quote !== 'string' || !item.quote.trim() ||
        item.quote.length > 1_000 || !('route' in item) || !isRoute(item.route) ||
        !('statistic' in item)) {
      throw new PermanentExtractionError('invalid_item');
    }
    const { route } = item;
    const span = locate(source, text, item.quote, latestStart);
    if (!span) throw new PermanentExtractionError('Unverified or ambiguous claim span');
    const { end } = span;
    let { start } = span;
    let quote = text.slice(start, end);
    const before = text.slice(0, start);
    const after = text.slice(end);
    if (quote.length > 1_000 || /[\p{L}\p{N}]$/u.test(before) ||
        /(?:^|\s)(?:не|няма|нито)\s+$/iu.test(before) ||
        (/^\d/u.test(quote) && /(?:\d[.,]|[-−+])$/u.test(before)) ||
        (/\d$/u.test(quote) && /^\s+%/u.test(after)) ||
        /^[\p{L}\p{N}%]|^[.,]\d/u.test(after)) {
      throw new PermanentExtractionError('clipped_span');
    }

    const right = after.trim();
    const ending = /^[.!]/u.test(right) ? quote + right[0] : quote;
    const endsSentence = !right || right === '.' || (/[.!]$/u.test(ending) && !yearAbbreviation.test(ending));
    let statistic: Statistic | null = null;
    if (route === 'statistics' && endsSentence) {
      // Preserve the quoted span unless a meaningful prefix needs checking.
      const boundary = Math.max(before.lastIndexOf('.'), before.lastIndexOf('!'), before.lastIndexOf('?'));
      const prefix = before.slice(boundary + 1).trimStart();
      const full = isIntroduction(prefix) ? quote : prefix + quote;
      if (full.length <= 1_000) {
        const earlier = before.slice(0, start - prefix.length).trimEnd();
        const candidate = groundedStatistic(item.statistic, full, earlier);
        if (candidate && (!yearAbbreviation.test(earlier) || candidate.context)) {
          statistic = candidate;
          start = end - full.length;
          quote = full;
        } else if (item.statistic !== null) {
          rejected?.('unconfirmed_statistic');
        }
      }
    }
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
}

function groundedStatistic(proposal: unknown, quote: string, before: string) {
  if (proposal === null) return recoverSplitYear(quote, before);
  if (!proposal || typeof proposal !== 'object' || Object.keys(proposal).length !== 6 ||
      !('indicator' in proposal) || !('country' in proposal) || !('year' in proposal) ||
      !('value' in proposal) || !('unit' in proposal) || !('approximate' in proposal) ||
      !indicators.some(entry => entry.indicator === proposal.indicator)) {
    throw new PermanentExtractionError('invalid_statistic');
  }
  const grounded = normalizeStatistic(proposal.indicator, quote, before);
  if (!grounded || proposal.year !== grounded.year || proposal.value !== grounded.value ||
      proposal.unit !== grounded.unit || proposal.approximate !== Boolean(grounded.approximate)) return null;
  // A guessed BG is never evidence of country. Keep an unscoped reference unscoped.
  if (proposal.country !== grounded.country && !(proposal.country === 'BG' && !grounded.country)) return null;
  return grounded;
}
