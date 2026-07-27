interface RateRecord {
  timestamp: number;
  requestCount: number;
  tokenCount: number;
}

export interface RateLimiterOptions {
  maxRpm: number;
  maxTpm: number;
  windowMs?: number;
}

/**
 * Estimates token count for an array of text strings.
 * Uses a heuristic of 1 token per ~4 characters plus 4 overhead tokens per text segment.
 */
export function estimateTokensForTexts(texts: string[]): number {
  let charCount = 0;
  for (const text of texts) {
    charCount += text.length;
  }
  return Math.ceil(charCount / 4) + texts.length * 4;
}

/**
 * Sliding window rate limiter enforcing RPM (Requests Per Minute) and TPM (Tokens Per Minute).
 */
export class SlidingWindowRateLimiter {
  private readonly maxRpm: number;
  private readonly maxTpm: number;
  private readonly windowMs: number;
  private readonly history: RateRecord[] = [];

  constructor(opts: RateLimiterOptions) {
    this.maxRpm = opts.maxRpm;
    this.maxTpm = opts.maxTpm;
    this.windowMs = opts.windowMs ?? 60_000;
  }

  get limits(): { maxRpm: number; maxTpm: number } {
    return { maxRpm: this.maxRpm, maxTpm: this.maxTpm };
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs;
    while (this.history.length > 0 && this.history[0]!.timestamp <= cutoff) {
      this.history.shift();
    }
  }

  /**
   * Waits until room is available for requestCount and tokenCount within the sliding window,
   * then records the usage and resolves.
   *
   * Throws immediately, instead of waiting, when requestCount or tokenCount alone exceed
   * the window's total capacity — no amount of waiting ever frees enough room for a request
   * that is larger than the whole budget, so looping would wait forever with no error and no
   * progress. Callers (e.g. GeminiBackend's auto-split) are expected to keep shrinking a batch
   * until each piece fits; this only fires once a piece can no longer be split further.
   */
  async acquire(requestCount: number, tokenCount: number): Promise<void> {
    if (requestCount > this.maxRpm) {
      throw new Error(
        `Rate limiter: a single request needs ${requestCount} requests, but the budget is ${this.maxRpm} RPM. ` +
          'This can never fit within the window — refusing to wait forever.',
      );
    }
    if (tokenCount > this.maxTpm) {
      throw new Error(
        `Rate limiter: a single request needs ~${tokenCount} tokens, but the budget is ${this.maxTpm} TPM. ` +
          'This can never fit within the window — refusing to wait forever. Raise GEMINI_MAX_TPM or shrink the input.',
      );
    }

    while (true) {
      const now = Date.now();
      this.prune(now);

      let currentRpm = 0;
      let currentTpm = 0;
      for (const rec of this.history) {
        currentRpm += rec.requestCount;
        currentTpm += rec.tokenCount;
      }

      if (currentRpm + requestCount <= this.maxRpm && currentTpm + tokenCount <= this.maxTpm) {
        this.history.push({
          timestamp: now,
          requestCount,
          tokenCount,
        });
        return;
      }

      const oldestTimestamp = this.history[0]?.timestamp ?? now;
      const waitMs = Math.max(50, oldestTimestamp + this.windowMs - now + 50);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}
