import { createHash, timingSafeEqual } from 'node:crypto';

export function audioToken(): string | undefined {
  const token = process.env.AUDIO_STREAM_TOKEN;
  if (process.env.NODE_ENV !== 'production' && token && /^[a-f0-9]{32}$/.test(token)) return token;
}

// The private demo has one paired credential. Never persist the bearer token.
export function audioOwner(authorization: string | undefined): string | undefined {
  const token = audioToken();
  if (!token || !authorization) return;
  const expected = Buffer.from(`Bearer ${token}`);
  const supplied = Buffer.from(authorization);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return;
  return createHash('sha256').update(token).digest('hex');
}
