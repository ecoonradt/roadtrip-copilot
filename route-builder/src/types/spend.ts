export const NANOS_PER_USD = 1_000_000_000;

export type SpendOperation =
  | 'copilot_alert'
  | 'copilot_batch_alerts'
  | 'copilot_day_title'
  | 'scout_chat'
  | 'itinerary_storage';

export type TurnStatus = 'success' | 'error' | 'aborted';

export interface InfraUsageMetrics {
  lambdaDurationMs: number;
  lambdaRequests: number;
  s3GetOrHeadOps: number;
  s3PutOrListOps: number;
  s3DeleteOps: number;
  cloudFrontRequests: number;
  cloudFrontEgressBytes: number;
  costNanos: number;
}

export interface SpendBreakdownBucket {
  turns: number;
  aiCalls: number;
  unmeteredAiCalls: number;
  stalePricedAiCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
  googlePlacesCalls: number;
  braveSearchCalls: number;
  lambdaDurationMs: number;
  lambdaRequests: number;
  s3GetOrHeadOps: number;
  s3PutOrListOps: number;
  s3DeleteOps: number;
  cloudFrontRequests: number;
  cloudFrontEgressBytes: number;
  aiCostNanos: number;
  toolCostNanos: number;
  infraCostNanos: number;
  totalCostNanos: number;
  aiCostUsd: string;
  toolCostUsd: string;
  infraCostUsd: string;
  totalCostUsd: string;
}

export interface SpendTurnRecord {
  turnId: string;
  timestamp: string;
  operation: SpendOperation;
  status: TurnStatus;
  providerId?: string;
  modelId?: string;
  aiCalls: number;
  unmeteredAiCalls: number;
  stalePricedAiCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
  googlePlacesCalls: number;
  braveSearchCalls: number;
  infra: InfraUsageMetrics;
  aiCostNanos: number;
  toolCostNanos: number;
  infraCostNanos: number;
  totalCostNanos: number;
  totalCostUsd: string;
}

export interface UserSpendLedger {
  schemaVersion: 1;
  userEmail: string;
  updatedAt: string;
  totals: SpendBreakdownBucket;
  byMonth: Record<string, SpendBreakdownBucket>;
  byDay: Record<string, SpendBreakdownBucket>;
  byModel: Record<string, SpendBreakdownBucket>;
  byOperation: Partial<Record<SpendOperation, SpendBreakdownBucket>>;
  recentTurns: SpendTurnRecord[];
}

export interface SpendBillingSummary {
  recoveryFactor: string;
  rawTotalCostNanos: number;
  rawTotalCostUsd: string;
  bufferCostNanos: number;
  bufferCostUsd: string;
  billedTotalCostNanos: number;
  billedTotalCostUsd: string;
}

export interface UserSpendResponse extends UserSpendLedger {
  billing: SpendBillingSummary;
}

export interface TurnSpendSnapshot {
  aiCostNanos: number;
  toolCostNanos: number;
  infraCostNanos: number;
  rawTotalCostNanos: number;
  bufferCostNanos: number;
  billedTotalCostNanos: number;
  billedTotalCostUsd: string;
  recoveryFactor: string;
  aiCalls: number;
  unmeteredAiCalls: number;
  googlePlacesCalls: number;
  braveSearchCalls: number;
  inputTokens: number;
  outputTokens: number;
}

export interface ScoutSessionSpend {
  turns: number;
  aiCalls: number;
  unmeteredAiCalls: number;
  googlePlacesCalls: number;
  braveSearchCalls: number;
  inputTokens: number;
  outputTokens: number;
  aiCostNanos: number;
  toolCostNanos: number;
  infraCostNanos: number;
  rawTotalCostNanos: number;
  bufferCostNanos: number;
  billedTotalCostNanos: number;
  recoveryFactor: string;
}
