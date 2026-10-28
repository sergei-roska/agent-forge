import { describe, expect, it } from 'vitest';
import { truncateText } from '../../src/search/projection.js';

describe('truncateText budget', () => {
  it.each(['middle', 'head', 'tail'] as const)('%s output stays within every small budget', (strategy) => {
    for (let budget = 0; budget <= 8; budget++) {
      const result = truncateText('abcdefghijklmnopqrstuvwxyz', budget, strategy);
      expect(result.length).toBeLessThanOrEqual(budget);
      if (budget === 0) expect(result).toBe('');
      else if (budget <= 3) expect(result).toBe('.'.repeat(budget));
      else expect(result).toContain('...');
    }
  });

  it('returns short text unchanged for each strategy', () => {
    for (const strategy of ['middle', 'head', 'tail'] as const) {
      expect(truncateText('small', 5, strategy)).toBe('small');
    }
  });
});
