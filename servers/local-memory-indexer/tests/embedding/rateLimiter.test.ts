import { describe, it, expect } from 'vitest';
import { SlidingWindowRateLimiter, estimateTokensForTexts } from '../../src/indexer/embedding/rateLimiter.js';

describe('estimateTokensForTexts', () => {
  it('estimates roughly 1 token per 4 chars plus per-text overhead', () => {
    expect(estimateTokensForTexts(['abcd'])).toBe(1 + 4); // 4 chars / 4 + 4 overhead
    expect(estimateTokensForTexts(['abcd', 'efgh'])).toBe(2 * (1 + 4));
  });

  it('returns 0 for an empty list', () => {
    expect(estimateTokensForTexts([])).toBe(0);
  });
});

describe('SlidingWindowRateLimiter', () => {
  it('grants requests immediately while under both budgets', async () => {
    const limiter = new SlidingWindowRateLimiter({ maxRpm: 90, maxTpm: 27_000 });
    const start = Date.now();
    await limiter.acquire(1, 1000);
    await limiter.acquire(1, 1000);
    expect(Date.now() - start).toBeLessThan(100);
  });

  it('accumulates usage across calls within the same window', async () => {
    const limiter = new SlidingWindowRateLimiter({ maxRpm: 90, maxTpm: 1000, windowMs: 10_000 });
    await limiter.acquire(1, 600);
    // 600 + 500 > 1000 → must wait, but the window is long, so bound the wait with a race.
    const result = await Promise.race([
      limiter.acquire(1, 500).then(() => 'resolved' as const),
      new Promise<'timed_out'>((resolve) => setTimeout(() => resolve('timed_out'), 300)),
    ]);
    expect(result).toBe('timed_out');
  });

  it('frees budget once the window slides past old usage', async () => {
    const limiter = new SlidingWindowRateLimiter({ maxRpm: 90, maxTpm: 100, windowMs: 150 });
    await limiter.acquire(1, 90); // fills almost the whole TPM budget
    const start = Date.now();
    await limiter.acquire(1, 90); // must wait for the first record to expire
    expect(Date.now() - start).toBeGreaterThanOrEqual(100);
  });

  it('enforces RPM independently of TPM', async () => {
    const limiter = new SlidingWindowRateLimiter({ maxRpm: 1, maxTpm: 1_000_000, windowMs: 10_000 });
    await limiter.acquire(1, 10);
    const result = await Promise.race([
      limiter.acquire(1, 10).then(() => 'resolved' as const),
      new Promise<'timed_out'>((resolve) => setTimeout(() => resolve('timed_out'), 300)),
    ]);
    expect(result).toBe('timed_out');
  });

  describe('structurally impossible requests fail fast instead of hanging forever', () => {
    it('throws immediately when a single request needs more tokens than the entire TPM budget', async () => {
      const limiter = new SlidingWindowRateLimiter({ maxRpm: 90, maxTpm: 100 });
      const result = await Promise.race([
        limiter.acquire(1, 500).then(() => 'resolved' as const),
        new Promise<'timed_out'>((resolve) => setTimeout(() => resolve('timed_out'), 500)),
      ]).catch((e) => e as Error);
      expect(result).toBeInstanceOf(Error);
      expect((result as Error).message).toMatch(/can never fit/);
    });

    it('throws immediately when a single request needs more requests than the entire RPM budget', async () => {
      const limiter = new SlidingWindowRateLimiter({ maxRpm: 1, maxTpm: 1_000_000 });
      await expect(limiter.acquire(5, 10)).rejects.toThrow(/can never fit/);
    });
  });
});
