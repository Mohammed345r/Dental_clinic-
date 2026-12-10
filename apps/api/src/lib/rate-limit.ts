/**
 * Fixed-window rate limits for sign-in, password reset and the public endpoints (NFR, FR-SEC-01).
 * Kept in process memory: enough for one API instance. With several instances behind a load
 * balancer, move the counters to Redis behind the same function.
 */
import { HttpError } from './errors.js';

const windows = new Map<string, { count: number; resetAt: number }>();
let sweepAt = 0;
// Off under the test runner (hundreds of sign-ups from one address); the rate-limit tests switch it on.
let enabled = !process.env.VITEST && process.env.RATE_LIMITS !== 'off';
export const setRateLimits = (on: boolean) => { enabled = on; windows.clear(); };

export function rateLimit(key: string, max: number, windowMs: number) {
  if (!enabled) return;
  const now = Date.now();
  if (now > sweepAt) { for (const [k, w] of windows) if (w.resetAt <= now) windows.delete(k); sweepAt = now + 60_000; }
  let w = windows.get(key);
  if (!w || w.resetAt <= now) { w = { count: 0, resetAt: now + windowMs }; windows.set(key, w); }
  w.count++;
  if (w.count > max) {
    const retry = Math.ceil((w.resetAt - now) / 1000);
    throw new HttpError(429, 'too_many_requests', 'Too many attempts. Try again later.', { retry_after: retry });
  }
}

/** Every public endpoint: per address, a looser limit for reads than for writes. */
export function publicLimit(ip: string, method: string) {
  if (method === 'GET' || method === 'HEAD') rateLimit(`pub-get:${ip}`, 300, 60_000);
  else rateLimit(`pub-post:${ip}`, 30, 60_000);
}
