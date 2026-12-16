import { describe, expect, it } from 'vitest';
import type { AiModelOption } from '../types/ai';
import type { TurnStatus } from '../types/spend';
import { makeTurnSpend } from '../test-helpers/spendFixtures';
import {
  accumulateScoutSessionSpend,
  applyRecoveryFactorNanos,
  calculateBufferNanos,
  formatCount,
  formatLocalTimestamp,
  formatRecoveryBufferPercent,
  formatSpendOperationLabel,
  formatSpendUsdFromNanos,
  formatTurnStatusLabel,
  formatUtcDayLabel,
  formatUtcMonthLabel,
  parseRecoveryFactor,
  resolveModelDisplayName,
} from './spendFormat';

const CATALOG: AiModelOption[] = [
  {
    id: 'google/gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    provider: 'Google',
    description: 'Scout default',
    role: 'both',
  },
  {
    id: 'anthropic/claude-haiku-5.5',
    name: 'Claude Haiku 5.5',
    provider: 'Anthropic',
    description: 'Copywriter default',
    role: 'copywriter',
  },
];

describe('spendFormat utilities', () => {
  it('formats nanodollars accurately rounded to cents across zero, sub-cent, multi-cent, and large totals', () => {
    expect(formatSpendUsdFromNanos(0)).toBe('$0.00');
    expect(formatSpendUsdFromNanos(1)).toBe('$0.00');
    expect(formatSpendUsdFromNanos(49_999)).toBe('$0.00');
    expect(formatSpendUsdFromNanos(4_999_999)).toBe('$0.00');
    expect(formatSpendUsdFromNanos(5_000_000)).toBe('$0.01');
    expect(formatSpendUsdFromNanos(9_950_000)).toBe('$0.01');
    expect(formatSpendUsdFromNanos(10_000_000)).toBe('$0.01');
    expect(formatSpendUsdFromNanos(14_999_999)).toBe('$0.01');
    expect(formatSpendUsdFromNanos(15_000_000)).toBe('$0.02');
    expect(formatSpendUsdFromNanos(1_420_000_000)).toBe('$1.42');
    expect(formatSpendUsdFromNanos(1_234_560_000_000)).toBe('$1,234.56');

    expect(() => formatSpendUsdFromNanos(-1)).toThrow();
    expect(() => formatSpendUsdFromNanos(1.5)).toThrow();
  });

  it('computes recovery factor math and buffer percentages with exact BigInt arithmetic', () => {
    expect(parseRecoveryFactor('1.25')).toEqual({ numerator: 125n, denominator: 100n });
    expect(applyRecoveryFactorNanos(400_000, '1.25')).toBe(500_000);
    expect(applyRecoveryFactorNanos(2, '1.25')).toBe(3);
    expect(calculateBufferNanos(400_000, '1.25')).toBe(100_000);
    expect(calculateBufferNanos(400_000, '1.0')).toBe(0);

    // Client/server parity vectors (must match server/services/spendMath.test.ts)
    const parityCases: Array<[number, string, number]> = [
      [0, '1.25', 0],
      [1, '1.5', 2],
      [2, '1.25', 3],
      [3, '1.125', 3],
      [420_000, '1.25', 525_000],
      [1_000_000_000, '1.0', 1_000_000_000],
      [1_000_000_000, '1.125', 1_125_000_000],
    ];
    for (const [raw, factor, expected] of parityCases) {
      expect(applyRecoveryFactorNanos(raw, factor)).toBe(expected);
    }

    expect(formatRecoveryBufferPercent('1.25')).toBe('25%');
    expect(formatRecoveryBufferPercent('1.125')).toBe('12.5%');
    expect(formatRecoveryBufferPercent('1.005')).toBe('0.5%');
    expect(formatRecoveryBufferPercent('1.0')).toBe('0%');
    expect(formatRecoveryBufferPercent('2')).toBe('100%');

    for (const invalid of ['', ' ', '0', '0.99', '0.9999999999', '-1', 'abc', '1.1234567890']) {
      expect(() => parseRecoveryFactor(invalid)).toThrow();
    }
  });

  it('maps operation enums and turn statuses to human-friendly labels', () => {
    expect(formatSpendOperationLabel('scout_chat')).toBe('Route Scout');
    expect(formatSpendOperationLabel('copilot_alert')).toBe('Waypoint Alerts');
    expect(formatSpendOperationLabel('copilot_batch_alerts')).toBe('Batch Alerts');
    expect(formatSpendOperationLabel('copilot_day_title')).toBe('Day Titles');
    expect(formatSpendOperationLabel('itinerary_storage')).toBe('Route Storage');

    expect(formatTurnStatusLabel('success')).toBe('Completed');
    expect(formatTurnStatusLabel('error')).toBe('Error');
    expect(formatTurnStatusLabel('aborted')).toBe('Cancelled');
    expect(formatTurnStatusLabel('mystery' as TurnStatus)).toBe('Unknown');
  });

  it('resolves provider-neutral model display names from catalog or clean fallback', () => {
    expect(resolveModelDisplayName('openrouter:google/gemini-4-hydrogen', CATALOG)).toBe(
      'Gemini 4 Hydrogen'
    );
    expect(resolveModelDisplayName('anthropic/claude-haiku-5.5', CATALOG)).toBe(
      'Claude Haiku 5.5'
    );
    expect(resolveModelDisplayName('openrouter:~openai/gpt-6.2-sol:free', CATALOG)).toBe(
      'GPT 6.2 Sol'
    );
    expect(resolveModelDisplayName('', CATALOG)).toBe('AI Model');
  });

  it('accumulates Route Scout session spend across turns cleanly', () => {
    const afterFirst = accumulateScoutSessionSpend(
      undefined,
      makeTurnSpend({
        aiCostNanos: 1_000_000,
        toolCostNanos: 35_000_000,
        infraCostNanos: 5_000,
        googlePlacesCalls: 1,
        inputTokens: 200,
        outputTokens: 80,
      })
    );

    const afterSecond = accumulateScoutSessionSpend(
      afterFirst,
      makeTurnSpend({
        aiCostNanos: 500_000,
        toolCostNanos: 5_000_000,
        infraCostNanos: 3_000,
        aiCalls: 2,
        unmeteredAiCalls: 1,
        braveSearchCalls: 1,
        inputTokens: 300,
        outputTokens: 40,
      })
    );

    expect(afterSecond).toEqual({
      turns: 2,
      aiCalls: 3,
      unmeteredAiCalls: 1,
      googlePlacesCalls: 1,
      braveSearchCalls: 1,
      inputTokens: 500,
      outputTokens: 120,
      aiCostNanos: 1_500_000,
      toolCostNanos: 40_000_000,
      infraCostNanos: 8_000,
      rawTotalCostNanos: 41_508_000,
      bufferCostNanos: 10_377_000,
      billedTotalCostNanos: 51_885_000,
      recoveryFactor: '1.25',
    });
  });

  it('formats counts, UTC calendar labels, and local timestamps cleanly', () => {
    expect(formatCount(1234567)).toBe('1,234,567');
    expect(formatCount(Number.NaN)).toBe('—');
    expect(formatCount(Number.POSITIVE_INFINITY)).toBe('—');
    expect(formatUtcMonthLabel('2026-12')).toBe('Dec 2026');
    expect(formatUtcDayLabel('2026-12-13')).toBe('Dec 13, 2026');
    expect(formatLocalTimestamp('')).toBe('');
    expect(formatLocalTimestamp('not-a-date')).toBe('not-a-date');
    const formattedTs = formatLocalTimestamp('2026-12-13T10:15:00.000Z');
    expect(formattedTs).not.toBe('');
    expect(formattedTs).not.toBe('2026-12-13T10:15:00.000Z');
  });
});
