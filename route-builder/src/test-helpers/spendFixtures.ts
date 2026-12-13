import type {
  SpendBreakdownBucket,
  SpendTurnRecord,
  TurnSpendSnapshot,
  UserSpendResponse,
} from '../types/spend';
import { applyRecoveryFactorNanos } from '../utils/spendFormat';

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
    aiCostUsd: (aiCostNanos / 1_000_000_000).toFixed(6),
    toolCostUsd: (toolCostNanos / 1_000_000_000).toFixed(6),
    infraCostUsd: (infraCostNanos / 1_000_000_000).toFixed(6),
    totalCostUsd: (totalCostNanos / 1_000_000_000).toFixed(6),
    ...overrides,
  };
}

export function makeSpendTurn(
  index: number,
  overrides: Partial<SpendTurnRecord> = {}
): SpendTurnRecord {
  const sec = String(index % 60).padStart(2, '0');
  const aiCostNanos = overrides.aiCostNanos ?? 5_000_000;
  const toolCostNanos = overrides.toolCostNanos ?? 4_000_000;
  const infraCostNanos = overrides.infraCostNanos ?? 1_000_000;
  const totalCostNanos =
    overrides.totalCostNanos ?? aiCostNanos + toolCostNanos + infraCostNanos;

  return {
    turnId: `turn_${index}`,
    timestamp: `2026-12-13T10:15:${sec}.000Z`,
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
    totalCostUsd: (totalCostNanos / 1_000_000_000).toFixed(6),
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
      (billedTotalCostNanos / 1_000_000_000).toFixed(6),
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
      rawTotalCostUsd: (rawTotalCostNanos / 1_000_000_000).toFixed(6),
      bufferCostNanos,
      bufferCostUsd: (bufferCostNanos / 1_000_000_000).toFixed(6),
      billedTotalCostNanos,
      billedTotalCostUsd: (billedTotalCostNanos / 1_000_000_000).toFixed(6),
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
