import { describe, it, expect } from 'vitest';
import {
  applyTurnToLedger,
  createEmptySpendBreakdownBucket,
  createEmptyUserSpendLedger,
  normalizeUserEmail,
  parseStoredLedger,
  PRUNED_BY_DAY_LIMIT,
  PRUNED_RECENT_TURNS,
} from './spendLedger.js';
import { SpendConfigError, SpendValueError } from './spendMath.js';
import { MAX_LEDGER_BYTES, MAX_RECENT_TURNS, type SpendTurnRecord } from '../types/spend.js';

function makeTurn(overrides: Partial<SpendTurnRecord> & { turnId: string }): SpendTurnRecord {
  const infra = overrides.infra ?? {
    lambdaDurationMs: 0,
    lambdaRequests: 0,
    s3GetOrHeadOps: 0,
    s3PutOrListOps: 0,
    s3DeleteOps: 0,
    cloudFrontRequests: 0,
    cloudFrontEgressBytes: 0,
    costNanos: 0,
  };
  return {
    timestamp: '2026-12-10T14:20:00.000Z',
    operation: 'copilot_alert',
    status: 'success',
    aiCalls: 0,
    unmeteredAiCalls: 0,
    stalePricedAiCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    googlePlacesCalls: 0,
    braveSearchCalls: 0,
    aiCostNanos: 0,
    toolCostNanos: 0,
    infraCostNanos: infra.costNanos,
    totalCostNanos: infra.costNanos,
    totalCostUsd: '0.000000000',
    ...overrides,
    infra,
  };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const prop of Object.values(value as Record<string, unknown>)) {
      deepFreeze(prop);
    }
  }
  return value;
}

describe('spendLedger domain', () => {
  describe('Factories & Email Normalization', () => {
    it('normalizes userEmail and initializes an empty schema v1 ledger', () => {
      expect(normalizeUserEmail(undefined)).toBe('local-dev@localhost');
      expect(normalizeUserEmail('   ')).toBe('local-dev@localhost');
      expect(normalizeUserEmail('  Driver+Tag@Example.COM ')).toBe('driver+tag@example.com');

      const ledger = createEmptyUserSpendLedger('Driver+Test@Example.COM');
      expect(ledger).toEqual({
        schemaVersion: 1,
        userEmail: 'driver+test@example.com',
        updatedAt: '',
        totals: {
          turns: 0,
          aiCalls: 0,
          unmeteredAiCalls: 0,
          stalePricedAiCalls: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadInputTokens: 0,
          cacheWriteInputTokens: 0,
          googlePlacesCalls: 0,
          braveSearchCalls: 0,
          lambdaDurationMs: 0,
          lambdaRequests: 0,
          s3GetOrHeadOps: 0,
          s3PutOrListOps: 0,
          s3DeleteOps: 0,
          cloudFrontRequests: 0,
          cloudFrontEgressBytes: 0,
          aiCostNanos: 0,
          toolCostNanos: 0,
          infraCostNanos: 0,
          totalCostNanos: 0,
          aiCostUsd: '0.000000000',
          toolCostUsd: '0.000000000',
          infraCostUsd: '0.000000000',
          totalCostUsd: '0.000000000',
        },
        byMonth: {},
        byDay: {},
        byModel: {},
        byOperation: {},
        recentTurns: [],
      });
    });
  });

  describe('Rollups, UTC Bucketing, Caps & Pruning', () => {
    it('accumulates turns across totals, UTC byMonth/byDay, byModel, byOperation, and error/aborted/unmetered turns with exact literal nanodollar strings', () => {
      let tick = 0;
      const now = () => new Date(Date.UTC(2027, 0, 5, 9, 15, tick++));

      const turn1 = makeTurn({
        turnId: 'turn-1',
        timestamp: '2026-12-10T14:20:00.000Z',
        operation: 'copilot_alert',
        status: 'success',
        providerId: 'openrouter',
        modelId: '~anthropic/claude-haiku-latest',
        aiCalls: 1,
        inputTokens: 120,
        outputTokens: 35,
        cacheReadInputTokens: 20,
        infra: {
          lambdaDurationMs: 120,
          lambdaRequests: 1,
          s3GetOrHeadOps: 0,
          s3PutOrListOps: 0,
          s3DeleteOps: 0,
          cloudFrontRequests: 1,
          cloudFrontEgressBytes: 512,
          costNanos: 9_615,
        },
        aiCostNanos: 500_000,
        toolCostNanos: 0,
        infraCostNanos: 9_615,
        totalCostNanos: 509_615,
        totalCostUsd: '0.000509615',
      });

      // Turn 2 includes a non-UTC offset crossing midnight into 2026-12-11 UTC
      const turn2 = makeTurn({
        turnId: 'turn-2',
        timestamp: '2026-12-10T22:00:00.000-05:00',
        operation: 'scout_chat',
        status: 'aborted',
        providerId: 'openrouter',
        modelId: '~google/gemini-hydrogen-latest',
        aiCalls: 2,
        unmeteredAiCalls: 1,
        stalePricedAiCalls: 1,
        inputTokens: 500,
        outputTokens: 140,
        cacheReadInputTokens: 100,
        cacheWriteInputTokens: 10,
        googlePlacesCalls: 1,
        braveSearchCalls: 2,
        infra: {
          lambdaDurationMs: 1200,
          lambdaRequests: 1,
          s3GetOrHeadOps: 2,
          s3PutOrListOps: 1,
          s3DeleteOps: 0,
          cloudFrontRequests: 1,
          cloudFrontEgressBytes: 4096,
          costNanos: 22_358,
        },
        aiCostNanos: 4_250_000,
        toolCostNanos: 45_000_000,
        infraCostNanos: 22_358,
        totalCostNanos: 49_272_358,
        totalCostUsd: '0.049272358',
      });

      // Turn 3 crosses year boundary into 2027-01-01 UTC
      const turn3 = makeTurn({
        turnId: 'turn-3',
        timestamp: '2026-12-31T23:00:00.000-05:00',
        operation: 'itinerary_storage',
        status: 'error',
        infra: {
          lambdaDurationMs: 250,
          lambdaRequests: 1,
          s3GetOrHeadOps: 1,
          s3PutOrListOps: 1,
          s3DeleteOps: 1,
          cloudFrontRequests: 1,
          cloudFrontEgressBytes: 1024,
          costNanos: 9_067,
        },
        aiCostNanos: 0,
        toolCostNanos: 0,
        infraCostNanos: 9_067,
        totalCostNanos: 9_067,
        totalCostUsd: '0.000009067',
      });

      let ledger = createEmptyUserSpendLedger('driver@example.com');
      ledger = applyTurnToLedger(ledger, turn1, { now }).ledger;
      ledger = applyTurnToLedger(ledger, turn2, { now }).ledger;
      ledger = applyTurnToLedger(ledger, turn3, { now }).ledger;

      expect(ledger.schemaVersion).toBe(1);
      expect(ledger.userEmail).toBe('driver@example.com');
      expect(ledger.updatedAt).toBe('2027-01-05T09:15:02.000Z');

      expect(ledger.totals).toEqual({
        turns: 3,
        aiCalls: 3,
        unmeteredAiCalls: 1,
        stalePricedAiCalls: 1,
        inputTokens: 620,
        outputTokens: 175,
        cacheReadInputTokens: 120,
        cacheWriteInputTokens: 10,
        googlePlacesCalls: 1,
        braveSearchCalls: 2,
        lambdaDurationMs: 1570,
        lambdaRequests: 3,
        s3GetOrHeadOps: 3,
        s3PutOrListOps: 2,
        s3DeleteOps: 1,
        cloudFrontRequests: 3,
        cloudFrontEgressBytes: 5632,
        aiCostNanos: 4_750_000,
        toolCostNanos: 45_000_000,
        infraCostNanos: 41_040,
        totalCostNanos: 49_791_040,
        aiCostUsd: '0.004750000',
        toolCostUsd: '0.045000000',
        infraCostUsd: '0.000041040',
        totalCostUsd: '0.049791040',
      });

      expect(ledger.byMonth['2026-12']).toMatchObject({
        turns: 2,
        aiCalls: 3,
        unmeteredAiCalls: 1,
        aiCostNanos: 4_750_000,
        toolCostNanos: 45_000_000,
        infraCostNanos: 31_973,
        totalCostNanos: 49_781_973,
        totalCostUsd: '0.049781973',
      });
      expect(ledger.byMonth['2027-01']).toMatchObject({
        turns: 1,
        aiCalls: 0,
        aiCostNanos: 0,
        toolCostNanos: 0,
        infraCostNanos: 9_067,
        totalCostNanos: 9_067,
        totalCostUsd: '0.000009067',
      });

      expect(ledger.byDay['2026-12-10']?.totalCostUsd).toBe('0.000509615');
      expect(ledger.byDay['2026-12-11']?.totalCostUsd).toBe('0.049272358');
      expect(ledger.byDay['2026-12-31']).toBeUndefined();
      expect(ledger.byDay['2027-01-01']?.totalCostUsd).toBe('0.000009067');

      expect(Object.keys(ledger.byModel)).toEqual([
        'openrouter:~anthropic/claude-haiku-latest',
        'openrouter:~google/gemini-hydrogen-latest',
      ]);
      expect(ledger.byModel['openrouter:~anthropic/claude-haiku-latest']?.totalCostUsd).toBe(
        '0.000509615'
      );
      expect(ledger.byModel['openrouter:~google/gemini-hydrogen-latest']?.totalCostUsd).toBe(
        '0.049272358'
      );

      expect(ledger.byOperation.copilot_alert?.totalCostUsd).toBe('0.000509615');
      expect(ledger.byOperation.scout_chat?.totalCostUsd).toBe('0.049272358');
      expect(ledger.byOperation.itinerary_storage?.totalCostUsd).toBe('0.000009067');

      expect(ledger.recentTurns.map((t) => t.turnId)).toEqual(['turn-3', 'turn-2', 'turn-1']);
    });

    it('caps recentTurns at MAX_RECENT_TURNS (200) newest-first while preserving totals', () => {
      let ledger = createEmptyUserSpendLedger('driver@example.com');
      for (let i = 1; i <= 205; i++) {
        ledger = applyTurnToLedger(
          ledger,
          makeTurn({
            turnId: `turn-${i}`,
            aiCalls: 1,
            providerId: 'openrouter',
            modelId: '~anthropic/claude-haiku-latest',
            aiCostNanos: 1_000,
            totalCostNanos: 1_000,
            totalCostUsd: '0.000001000',
          })
        ).ledger;
      }

      expect(ledger.recentTurns).toHaveLength(MAX_RECENT_TURNS);
      expect(ledger.recentTurns[0]?.turnId).toBe('turn-205');
      expect(ledger.recentTurns[199]?.turnId).toBe('turn-6');
      expect(ledger.totals.turns).toBe(205);
      expect(ledger.totals.aiCostNanos).toBe(205_000);
      expect(ledger.totals.totalCostUsd).toBe('0.000205000');
    });

    it('enforces MAX_LEDGER_BYTES pruning (50 recentTurns, newest 400 byDay) and secondary recentTurns pop loop', () => {
      const baseLedger = createEmptyUserSpendLedger('heavy@example.com');
      const startMs = Date.UTC(2020, 0, 1);
      for (let d = 0; d < 2600; d++) {
        const dayKey = new Date(startMs + d * 86_400_000).toISOString().slice(0, 10);
        const bucket = createEmptySpendBreakdownBucket();
        bucket.turns = 1;
        bucket.aiCalls = 1;
        bucket.aiCostNanos = 1_000;
        bucket.totalCostNanos = 1_000;
        bucket.aiCostUsd = '0.000001000';
        bucket.totalCostUsd = '0.000001000';
        baseLedger.byDay[dayKey] = bucket;
      }
      baseLedger.totals = {
        ...createEmptySpendBreakdownBucket(),
        turns: 2600,
        aiCalls: 2600,
        aiCostNanos: 2_600_000,
        totalCostNanos: 2_600_000,
        aiCostUsd: '0.002600000',
        totalCostUsd: '0.002600000',
      };
      baseLedger.byMonth['2025-12'] = { ...baseLedger.totals };
      baseLedger.byModel['openrouter:~anthropic/claude-haiku-latest'] = { ...baseLedger.totals };
      baseLedger.byOperation.copilot_alert = { ...baseLedger.totals };

      for (let i = 1; i <= 200; i++) {
        baseLedger.recentTurns.push(
          makeTurn({
            turnId: `hist-${i}`,
            timestamp: '2026-12-01T00:00:00.000Z',
            providerId: 'openrouter',
            modelId: '~anthropic/claude-haiku-latest',
            aiCalls: 1,
            aiCostNanos: 1_000,
            totalCostNanos: 1_000,
            totalCostUsd: '0.000001000',
          })
        );
      }

      expect(Buffer.byteLength(JSON.stringify(baseLedger, null, 2), 'utf-8')).toBeGreaterThan(
        MAX_LEDGER_BYTES
      );

      const result = applyTurnToLedger(
        baseLedger,
        makeTurn({
          turnId: 'latest-turn-2601',
          timestamp: '2027-06-01T12:00:00.000Z',
          operation: 'scout_chat',
          providerId: 'openrouter',
          modelId: '~google/gemini-hydrogen-latest',
          aiCalls: 1,
          aiCostNanos: 400_000,
          totalCostNanos: 400_000,
          totalCostUsd: '0.000400000',
        })
      );

      expect(Buffer.byteLength(result.serialized, 'utf-8')).toBeLessThanOrEqual(MAX_LEDGER_BYTES);
      expect(result.ledger.recentTurns).toHaveLength(PRUNED_RECENT_TURNS);
      expect(result.ledger.recentTurns[0]?.turnId).toBe('latest-turn-2601');
      expect(Object.keys(result.ledger.byDay)).toHaveLength(PRUNED_BY_DAY_LIMIT);
      expect(result.ledger.byDay['2027-06-01']).toBeDefined();
      expect(result.ledger.byDay['2020-01-01']).toBeUndefined();
      expect(result.ledger.totals.turns).toBe(2601);
      expect(result.ledger.totals.totalCostUsd).toBe('0.003000000');

      // Secondary recentTurns.pop() loop triggers when compact bound still exceeds after 50-turn trim
      const compactLedger = createEmptyUserSpendLedger('compact@example.com');
      for (let i = 1; i <= 10; i++) {
        compactLedger.recentTurns.push(
          makeTurn({
            turnId: `compact-${i}`,
            providerId: 'openrouter',
            modelId: '~anthropic/claude-haiku-latest',
            aiCalls: 1,
            aiCostNanos: 1_000,
            totalCostNanos: 1_000,
            totalCostUsd: '0.000001000',
          })
        );
      }
      const tighterCap = applyTurnToLedger(
        compactLedger,
        makeTurn({
          turnId: 'compact-11',
          providerId: 'openrouter',
          modelId: '~anthropic/claude-haiku-latest',
          aiCalls: 1,
          aiCostNanos: 1_000,
          totalCostNanos: 1_000,
          totalCostUsd: '0.000001000',
        }),
        { maxLedgerBytes: 5_000 }
      );
      expect(Buffer.byteLength(tighterCap.serialized, 'utf-8')).toBeLessThanOrEqual(5_000);
      expect(tighterCap.ledger.recentTurns.length).toBeLessThan(11);
      expect(tighterCap.ledger.totals.aiCostNanos).toBe(1_000);
    });
  });

  describe('Validation & Immutability Guards', () => {
    it('rejects negative, fractional, NaN, invalid calendar dates, missing model metadata, stalePricedAiCalls > aiCalls, and mismatched-sum turns with SpendValueError', () => {
      const ledger = createEmptyUserSpendLedger('a@b.com');
      const badTurns: SpendTurnRecord[] = [
        makeTurn({ turnId: '' }),
        makeTurn({ turnId: 't1', timestamp: 'not-a-date' }),
        makeTurn({ turnId: 't1b', timestamp: '2026-02-30T00:00:00.000Z' }),
        makeTurn({ turnId: 't1c', timestamp: '2026-02-31' }),
        makeTurn({ turnId: 't2', aiCalls: -1 }),
        makeTurn({ turnId: 't3', inputTokens: 1.5 }),
        makeTurn({ turnId: 't3b', outputTokens: Number.NaN }),
        makeTurn({ turnId: 't3c', aiCalls: 1 }), // Missing providerId & modelId
        makeTurn({ turnId: 't3d', aiCalls: 1, providerId: 'openrouter', modelId: '   ' }),
        makeTurn({ turnId: 't3e', aiCalls: 1, unmeteredAiCalls: 2, providerId: 'openrouter', modelId: 'm' }),
        makeTurn({
          turnId: 't3e2',
          aiCalls: 1,
          stalePricedAiCalls: 2,
          providerId: 'openrouter',
          modelId: 'm',
        }),
        makeTurn({ turnId: 't3f', operation: 'invalid_op' as SpendTurnRecord['operation'] }),
        makeTurn({ turnId: 't3g', status: 'unknown' as SpendTurnRecord['status'] }),
        makeTurn({ turnId: 't4', aiCostNanos: 100, totalCostNanos: 0, totalCostUsd: '0.000000000' }),
        makeTurn({ turnId: 't5', aiCostNanos: 100, totalCostNanos: 100, totalCostUsd: '0.000001000' }),
        makeTurn({
          turnId: 't6',
          infra: {
            lambdaDurationMs: 10,
            lambdaRequests: 1,
            s3GetOrHeadOps: 0,
            s3PutOrListOps: 0,
            s3DeleteOps: 0,
            cloudFrontRequests: 0,
            cloudFrontEgressBytes: 0,
            costNanos: 500,
          },
          infraCostNanos: 0,
          totalCostNanos: 0,
          totalCostUsd: '0.000000000',
        }),
      ];

      for (const bad of badTurns) {
        expect(() => applyTurnToLedger(ledger, bad)).toThrow(SpendValueError);
      }
    });

    it('never mutates or aliases a deeply frozen input ledger or input turn', () => {
      const priorTurn = makeTurn({
        turnId: 'prior-1',
        timestamp: '2026-12-10T10:00:00.000Z',
        operation: 'copilot_alert',
        providerId: 'openrouter',
        modelId: '~anthropic/claude-haiku-latest',
        aiCalls: 1,
        aiCostNanos: 100_000,
        totalCostNanos: 100_000,
        totalCostUsd: '0.000100000',
      });
      const seeded = applyTurnToLedger(createEmptyUserSpendLedger('frozen@example.com'), priorTurn, {
        now: () => new Date('2026-12-10T10:00:01.000Z'),
      }).ledger;

      const frozenLedger = deepFreeze(seeded);
      const frozenTurn = deepFreeze(
        makeTurn({
          turnId: 'next-2',
          timestamp: '2026-12-10T12:00:00.000Z',
          operation: 'copilot_alert',
          providerId: 'openrouter',
          modelId: '~anthropic/claude-haiku-latest',
          aiCalls: 1,
          aiCostNanos: 250_000,
          totalCostNanos: 250_000,
          totalCostUsd: '0.000250000',
        })
      );

      const { ledger: next } = applyTurnToLedger(frozenLedger, frozenTurn, {
        now: () => new Date('2026-12-10T12:00:01.000Z'),
      });

      expect(next.totals.turns).toBe(2);
      expect(next.totals.aiCostNanos).toBe(350_000);
      expect(next.totals.totalCostUsd).toBe('0.000350000');
      expect(next.recentTurns).toHaveLength(2);

      // Strict non-aliasing checks (catches cloneTurn returning caller's reference)
      expect(next.recentTurns[0]).not.toBe(frozenTurn);
      expect(next.recentTurns[0]?.infra).not.toBe(frozenTurn.infra);
      expect(next.recentTurns[1]).not.toBe(frozenLedger.recentTurns[0]);
      expect(next.recentTurns[1]?.infra).not.toBe(frozenLedger.recentTurns[0]?.infra);
      expect(Object.isFrozen(next.recentTurns[0])).toBe(false);
      expect(Object.isFrozen(next.recentTurns[0]?.infra)).toBe(false);
      expect(Object.isFrozen(next.recentTurns[1])).toBe(false);
      expect(Object.isFrozen(next.recentTurns[1]?.infra)).toBe(false);
    });
  });

  describe('parseStoredLedger validation', () => {
    it('enforces userEmail ownership, updatedAt ISO format, and forbidden map keys', () => {
      const validLedger = {
        ...createEmptyUserSpendLedger('Owner@Example.COM'),
        updatedAt: '2026-12-10T14:20:00.000Z',
      };
      const parsed = parseStoredLedger(JSON.stringify(validLedger), 'owner@example.com');
      expect(parsed.userEmail).toBe('owner@example.com');
      expect(parsed.updatedAt).toBe('2026-12-10T14:20:00.000Z');

      const emptyUpdated = { ...createEmptyUserSpendLedger('owner@example.com'), updatedAt: '' };
      expect(parseStoredLedger(JSON.stringify(emptyUpdated), 'owner@example.com').updatedAt).toBe(
        ''
      );

      // Mismatched userEmail fails loudly with SpendConfigError
      const otherLedger = createEmptyUserSpendLedger('attacker@example.com');
      expect(() =>
        parseStoredLedger(JSON.stringify(otherLedger), 'owner@example.com')
      ).toThrow(SpendConfigError);

      // Non-string userEmail fails loudly
      expect(() =>
        parseStoredLedger(
          JSON.stringify({ ...createEmptyUserSpendLedger('owner@example.com'), userEmail: 123 }),
          'owner@example.com'
        )
      ).toThrow(SpendConfigError);

      // Invalid updatedAt fails loudly
      expect(() =>
        parseStoredLedger(
          JSON.stringify({
            ...createEmptyUserSpendLedger('owner@example.com'),
            updatedAt: 'not-an-iso-timestamp',
          }),
          'owner@example.com'
        )
      ).toThrow(SpendConfigError);

      // Forbidden prototype pollution keys fail loudly
      const protoPayload = '{"schemaVersion":1,"userEmail":"owner@example.com","updatedAt":"","totals":' +
        JSON.stringify(createEmptySpendBreakdownBucket()) +
        ',"byMonth":{"__proto__":' +
        JSON.stringify(createEmptySpendBreakdownBucket()) +
        '},"byDay":{},"byModel":{},"byOperation":{},"recentTurns":[]}';
      expect(() => parseStoredLedger(protoPayload, 'owner@example.com')).toThrow(SpendConfigError);
    });
  });
});
