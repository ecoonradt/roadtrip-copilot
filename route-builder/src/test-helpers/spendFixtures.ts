import type {
  SpendBreakdownBucket,
  SpendTurnRecord,
  TurnSpendSnapshot,
  UserSpendResponse,
} from '../types/spend';
import { applyRecoveryFactorNanos } from '../utils/spendFormat';

const NANOS_PER_USD_BIG = 1_000_000_000n;

function formatFixtureUsd(nanos: number): string {
  const big = BigInt(nanos);
  const whole = big / NANOS_PER_USD_BIG;
  const frac = (big % NANOS_PER_USD_BIG).toString().padStart(9, '0');
  return `${whole.toString()}.${frac}`;
}

export function makeSpendBucket(
  overrides: Partial<SpendBreakdownBucket> = {}
): SpendBreakdownBucket {
  const aiCostNanos = overrides.aiCostNanos ?? 0;
  const toolCostNanos = overrides.toolCostNanos ?? 0;
  const infraCostNanos = overrides.infraCostNanos ?? 0;
  const totalCostNanos =
    overrides.totalCostNanos ?? aiCostNanos + toolCostNanos + infraCostNanos;

  return {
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
    aiCostNanos,
    toolCostNanos,
    infraCostNanos,
    totalCostNanos,
    aiCostUsd: formatFixtureUsd(aiCostNanos),
    toolCostUsd: formatFixtureUsd(toolCostNanos),
    infraCostUsd: formatFixtureUsd(infraCostNanos),
    totalCostUsd: formatFixtureUsd(totalCostNanos),
    ...overrides,
  };
}

export function makeSpendTurn(
  index: number,
  overrides: Partial<SpendTurnRecord> = {}
): SpendTurnRecord {
  const timestamp = new Date(
    Date.UTC(2026, 11, 13, 10, 15, 59) - Math.max(0, index - 1) * 1000
  ).toISOString();
  const aiCostNanos = overrides.aiCostNanos ?? 5_000_000;
  const toolCostNanos = overrides.toolCostNanos ?? 4_000_000;
  const infraCostNanos = overrides.infraCostNanos ?? 1_000_000;
  const totalCostNanos =
    overrides.totalCostNanos ?? aiCostNanos + toolCostNanos + infraCostNanos;

  return {
    turnId: `turn_${index}`,
    timestamp,
    operation: 'scout_chat',
    status: 'success',
    providerId: 'openrouter',
    modelId: 'google/gemini-4-hydrogen',
    aiCalls: 1,
    unmeteredAiCalls: 0,
    stalePricedAiCalls: 0,
    inputTokens: 1200,
    outputTokens: 300,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    googlePlacesCalls: 0,
    braveSearchCalls: 0,
    infra: {
      lambdaDurationMs: 250,
      lambdaRequests: 1,
      s3GetOrHeadOps: 1,
      s3PutOrListOps: 1,
      s3DeleteOps: 0,
      cloudFrontRequests: 1,
      cloudFrontEgressBytes: 512,
      costNanos: infraCostNanos,
    },
    aiCostNanos,
    toolCostNanos,
    infraCostNanos,
    totalCostNanos,
    totalCostUsd: formatFixtureUsd(totalCostNanos),
    ...overrides,
  };
}

export function makeTurnSpend(
  overrides: Partial<TurnSpendSnapshot> = {}
): TurnSpendSnapshot {
  const recoveryFactor = overrides.recoveryFactor ?? '1.25';
  const aiCostNanos = overrides.aiCostNanos ?? 0;
  const toolCostNanos = overrides.toolCostNanos ?? 0;
  const infraCostNanos = overrides.infraCostNanos ?? 0;
  const rawTotalCostNanos =
    overrides.rawTotalCostNanos ?? aiCostNanos + toolCostNanos + infraCostNanos;
  const billedTotalCostNanos =
    overrides.billedTotalCostNanos ??
    applyRecoveryFactorNanos(rawTotalCostNanos, recoveryFactor);
  const bufferCostNanos =
    overrides.bufferCostNanos ?? billedTotalCostNanos - rawTotalCostNanos;

  return {
    aiCostNanos,
    toolCostNanos,
    infraCostNanos,
    rawTotalCostNanos,
    bufferCostNanos,
    billedTotalCostNanos,
    billedTotalCostUsd:
      overrides.billedTotalCostUsd ??
      formatFixtureUsd(billedTotalCostNanos),
    recoveryFactor,
    aiCalls: 1,
    unmeteredAiCalls: 0,
    googlePlacesCalls: 0,
    braveSearchCalls: 0,
    inputTokens: 200,
    outputTokens: 50,
    ...overrides,
  };
}

export interface SpendResponseOverrides {
  userEmail?: string;
  updatedAt?: string;
  recoveryFactor?: string;
  billedTotalCostNanos?: number;
  totals?: Partial<SpendBreakdownBucket>;
  byMonth?: Record<string, SpendBreakdownBucket>;
  byDay?: Record<string, SpendBreakdownBucket>;
  byModel?: Record<string, SpendBreakdownBucket>;
  byOperation?: UserSpendResponse['byOperation'];
  recentTurns?: SpendTurnRecord[];
}

export function makeSpendResponse(
  overrides: SpendResponseOverrides = {}
): UserSpendResponse {
  const recoveryFactor = overrides.recoveryFactor ?? '1.25';
  const totals = makeSpendBucket(overrides.totals);
  const rawTotalCostNanos = totals.totalCostNanos;
  const billedTotalCostNanos =
    overrides.billedTotalCostNanos ??
    applyRecoveryFactorNanos(rawTotalCostNanos, recoveryFactor);
  const bufferCostNanos = billedTotalCostNanos - rawTotalCostNanos;

  return {
    schemaVersion: 1,
    userEmail: overrides.userEmail ?? 'driver@example.com',
    updatedAt: overrides.updatedAt ?? '2026-12-13T10:00:00.000Z',
    totals,
    byMonth: overrides.byMonth ?? {},
    byDay: overrides.byDay ?? {},
    byModel: overrides.byModel ?? {},
    byOperation: overrides.byOperation ?? {},
    recentTurns: overrides.recentTurns ?? [],
    billing: {
      recoveryFactor,
      rawTotalCostNanos,
      rawTotalCostUsd: formatFixtureUsd(rawTotalCostNanos),
      bufferCostNanos,
      bufferCostUsd: formatFixtureUsd(bufferCostNanos),
      billedTotalCostNanos,
      billedTotalCostUsd: formatFixtureUsd(billedTotalCostNanos),
    },
  };
}

export function makeEmptySpendResponse(
  overrides: SpendResponseOverrides = {}
): UserSpendResponse {
  return makeSpendResponse({
    userEmail: 'local-dev@localhost',
    updatedAt: '',
    ...overrides,
    totals: { turns: 0, ...overrides.totals },
  });
}
