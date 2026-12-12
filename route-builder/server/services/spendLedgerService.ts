import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import crypto from 'node:crypto';
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  type PutObjectCommandInput,
} from '@aws-sdk/client-s3';
import {
  KeyedMutex,
  LockTimeoutError,
  PreconditionFailedError,
  sanitizeEmailForObjectKey,
} from './itineraryStorageService.js';
import {
  formatUsd,
  SpendConfigError,
  SpendValueError,
  toSafeNumberNanos,
} from './spendMath.js';
import {
  MAX_LEDGER_BYTES,
  MAX_RECENT_TURNS,
  type InfraUsageMetrics,
  type SpendBreakdownBucket,
  type SpendOperation,
  type SpendTurnRecord,
  type TurnStatus,
  type UserSpendLedger,
} from '../types/spend.js';

export { sanitizeEmailForObjectKey, LockTimeoutError, PreconditionFailedError };

export const MAX_S3_CAS_RETRIES = 4;
export const DEFAULT_SPEND_LOCK_TIMEOUT_MS = 2000;
export const PRUNED_RECENT_TURNS = 50;
export const PRUNED_BY_DAY_LIMIT = 400;

const VALID_OPERATIONS: ReadonlySet<SpendOperation> = new Set([
  'copilot_alert',
  'copilot_batch_alerts',
  'copilot_day_title',
  'scout_chat',
  'itinerary_storage',
]);

const VALID_STATUSES: ReadonlySet<TurnStatus> = new Set(['success', 'error', 'aborted']);
const FORBIDDEN_MAP_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export interface RecordTurnOptions {
  lockTimeoutMs?: number;
}

export interface ISpendLedgerService {
  getLedger(userEmail?: string): Promise<UserSpendLedger>;
  recordTurn(
    userEmail: string | undefined,
    turn: SpendTurnRecord,
    options?: RecordTurnOptions
  ): Promise<UserSpendLedger>;
}

export function normalizeUserEmail(userEmail?: string): string {
  return (userEmail || '').trim().toLowerCase() || 'local-dev@localhost';
}

export function createEmptySpendBreakdownBucket(): SpendBreakdownBucket {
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
    aiCostNanos: 0,
    toolCostNanos: 0,
    infraCostNanos: 0,
    totalCostNanos: 0,
    aiCostUsd: '0.000000000',
    toolCostUsd: '0.000000000',
    infraCostUsd: '0.000000000',
    totalCostUsd: '0.000000000',
  };
}

export function createEmptyUserSpendLedger(userEmail?: string): UserSpendLedger {
  return {
    schemaVersion: 1,
    userEmail: normalizeUserEmail(userEmail),
    updatedAt: '',
    totals: createEmptySpendBreakdownBucket(),
    byMonth: {},
    byDay: {},
    byModel: {},
    byOperation: {},
    recentTurns: [],
  };
}

function assertNonNegativeSafeInteger(
  value: unknown,
  field: string,
  ErrorClass: new (message: string) => Error = SpendValueError
): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    !Number.isSafeInteger(value)
  ) {
    throw new ErrorClass(`${field} must be a non-negative safe integer: ${String(value)}`);
  }
  return value;
}

function parseIsoTimestampToUtcDate(timestamp: unknown): Date {
  if (typeof timestamp !== 'string') {
    throw new SpendValueError(`turn.timestamp must be a valid ISO date string: ${String(timestamp)}`);
  }
  const match = timestamp.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/
  );
  if (!match) {
    throw new SpendValueError(`turn.timestamp must be a valid ISO date string: ${timestamp}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    throw new SpendValueError(`turn.timestamp contains an invalid calendar date: ${timestamp}`);
  }

  const parsedMs = Date.parse(timestamp);
  if (!Number.isFinite(parsedMs)) {
    throw new SpendValueError(`turn.timestamp must be a valid ISO date string: ${timestamp}`);
  }
  return new Date(parsedMs);
}

function validateTurnRecord(
  turn: SpendTurnRecord,
  ErrorClass: new (message: string) => Error = SpendValueError
): { utcMonthKey: string; utcDayKey: string } {
  if (!turn || typeof turn !== 'object' || Array.isArray(turn)) {
    throw new ErrorClass('SpendTurnRecord must be an object');
  }
  if (typeof turn.turnId !== 'string' || !turn.turnId.trim()) {
    throw new ErrorClass('turn.turnId must be a non-empty string');
  }
  let utcDate: Date;
  try {
    utcDate = parseIsoTimestampToUtcDate(turn.timestamp);
  } catch (err: unknown) {
    if (ErrorClass === SpendValueError) {
      throw err;
    }
    throw new ErrorClass(err instanceof Error ? err.message : String(err));
  }
  const utcIso = utcDate.toISOString();
  const utcMonthKey = utcIso.slice(0, 7);
  const utcDayKey = utcIso.slice(0, 10);

  if (!VALID_OPERATIONS.has(turn.operation)) {
    throw new ErrorClass(`turn.operation is invalid: ${String(turn.operation)}`);
  }
  if (!VALID_STATUSES.has(turn.status)) {
    throw new ErrorClass(`turn.status is invalid: ${String(turn.status)}`);
  }
  if (!turn.infra || typeof turn.infra !== 'object' || Array.isArray(turn.infra)) {
    throw new ErrorClass('turn.infra must be an object');
  }

  const aiCalls = assertNonNegativeSafeInteger(turn.aiCalls, 'turn.aiCalls', ErrorClass);
  const unmeteredAiCalls = assertNonNegativeSafeInteger(
    turn.unmeteredAiCalls,
    'turn.unmeteredAiCalls',
    ErrorClass
  );
  const stalePricedAiCalls = assertNonNegativeSafeInteger(
    turn.stalePricedAiCalls,
    'turn.stalePricedAiCalls',
    ErrorClass
  );
  if (unmeteredAiCalls > aiCalls) {
    throw new ErrorClass(
      `turn.unmeteredAiCalls (${unmeteredAiCalls}) cannot exceed turn.aiCalls (${aiCalls})`
    );
  }
  if (stalePricedAiCalls > aiCalls) {
    throw new ErrorClass(
      `turn.stalePricedAiCalls (${stalePricedAiCalls}) cannot exceed turn.aiCalls (${aiCalls})`
    );
  }

  if (turn.providerId !== undefined && (typeof turn.providerId !== 'string' || !turn.providerId.trim())) {
    throw new ErrorClass('turn.providerId must be a non-empty string when provided');
  }
  if (turn.modelId !== undefined && (typeof turn.modelId !== 'string' || !turn.modelId.trim())) {
    throw new ErrorClass('turn.modelId must be a non-empty string when provided');
  }
  if (aiCalls > 0) {
    if (typeof turn.providerId !== 'string' || !turn.providerId.trim()) {
      throw new ErrorClass('turn.providerId is required when turn.aiCalls > 0');
    }
    if (typeof turn.modelId !== 'string' || !turn.modelId.trim()) {
      throw new ErrorClass('turn.modelId is required when turn.aiCalls > 0');
    }
  }

  assertNonNegativeSafeInteger(turn.inputTokens, 'turn.inputTokens', ErrorClass);
  assertNonNegativeSafeInteger(turn.outputTokens, 'turn.outputTokens', ErrorClass);
  assertNonNegativeSafeInteger(turn.cacheReadInputTokens, 'turn.cacheReadInputTokens', ErrorClass);
  assertNonNegativeSafeInteger(turn.cacheWriteInputTokens, 'turn.cacheWriteInputTokens', ErrorClass);
  assertNonNegativeSafeInteger(turn.googlePlacesCalls, 'turn.googlePlacesCalls', ErrorClass);
  assertNonNegativeSafeInteger(turn.braveSearchCalls, 'turn.braveSearchCalls', ErrorClass);

  assertNonNegativeSafeInteger(turn.infra.lambdaDurationMs, 'turn.infra.lambdaDurationMs', ErrorClass);
  assertNonNegativeSafeInteger(turn.infra.lambdaRequests, 'turn.infra.lambdaRequests', ErrorClass);
  assertNonNegativeSafeInteger(turn.infra.s3GetOrHeadOps, 'turn.infra.s3GetOrHeadOps', ErrorClass);
  assertNonNegativeSafeInteger(turn.infra.s3PutOrListOps, 'turn.infra.s3PutOrListOps', ErrorClass);
  assertNonNegativeSafeInteger(turn.infra.s3DeleteOps, 'turn.infra.s3DeleteOps', ErrorClass);
  assertNonNegativeSafeInteger(
    turn.infra.cloudFrontRequests,
    'turn.infra.cloudFrontRequests',
    ErrorClass
  );
  assertNonNegativeSafeInteger(
    turn.infra.cloudFrontEgressBytes,
    'turn.infra.cloudFrontEgressBytes',
    ErrorClass
  );
  const infraCostNanos = assertNonNegativeSafeInteger(
    turn.infra.costNanos,
    'turn.infra.costNanos',
    ErrorClass
  );

  const aiCostNanos = assertNonNegativeSafeInteger(turn.aiCostNanos, 'turn.aiCostNanos', ErrorClass);
  const toolCostNanos = assertNonNegativeSafeInteger(
    turn.toolCostNanos,
    'turn.toolCostNanos',
    ErrorClass
  );
  const turnInfraCostNanos = assertNonNegativeSafeInteger(
    turn.infraCostNanos,
    'turn.infraCostNanos',
    ErrorClass
  );
  const totalCostNanos = assertNonNegativeSafeInteger(
    turn.totalCostNanos,
    'turn.totalCostNanos',
    ErrorClass
  );

  if (infraCostNanos !== turnInfraCostNanos) {
    throw new ErrorClass(
      `turn.infra.costNanos (${infraCostNanos}) must match turn.infraCostNanos (${turnInfraCostNanos})`
    );
  }
  const expectedTotal = BigInt(aiCostNanos) + BigInt(toolCostNanos) + BigInt(turnInfraCostNanos);
  if (expectedTotal !== BigInt(totalCostNanos)) {
    throw new ErrorClass(
      `turn.totalCostNanos (${totalCostNanos}) must equal aiCostNanos + toolCostNanos + infraCostNanos (${expectedTotal})`
    );
  }
  const expectedUsd = formatUsd(totalCostNanos);
  if (turn.totalCostUsd !== expectedUsd) {
    throw new ErrorClass(
      `turn.totalCostUsd (${turn.totalCostUsd}) must match formatUsd(totalCostNanos) (${expectedUsd})`
    );
  }

  return { utcMonthKey, utcDayKey };
}

function sumSafeCount(a: number, b: number): number {
  return toSafeNumberNanos(BigInt(a) + BigInt(b));
}

function cloneBucket(bucket: SpendBreakdownBucket): SpendBreakdownBucket {
  return { ...bucket };
}

function cloneInfra(infra: InfraUsageMetrics): InfraUsageMetrics {
  return { ...infra };
}

function cloneTurn(turn: SpendTurnRecord): SpendTurnRecord {
  return {
    ...turn,
    infra: cloneInfra(turn.infra),
  };
}

function addTurnToBucket(
  existing: SpendBreakdownBucket | undefined,
  turn: SpendTurnRecord
): SpendBreakdownBucket {
  const base = existing ? cloneBucket(existing) : createEmptySpendBreakdownBucket();
  const aiCostNanos = sumSafeCount(base.aiCostNanos, turn.aiCostNanos);
  const toolCostNanos = sumSafeCount(base.toolCostNanos, turn.toolCostNanos);
  const infraCostNanos = sumSafeCount(base.infraCostNanos, turn.infraCostNanos);
  const totalCostNanos = toSafeNumberNanos(
    BigInt(aiCostNanos) + BigInt(toolCostNanos) + BigInt(infraCostNanos)
  );

  return {
    turns: sumSafeCount(base.turns, 1),
    aiCalls: sumSafeCount(base.aiCalls, turn.aiCalls),
    unmeteredAiCalls: sumSafeCount(base.unmeteredAiCalls, turn.unmeteredAiCalls),
    stalePricedAiCalls: sumSafeCount(base.stalePricedAiCalls, turn.stalePricedAiCalls),
    inputTokens: sumSafeCount(base.inputTokens, turn.inputTokens),
    outputTokens: sumSafeCount(base.outputTokens, turn.outputTokens),
    cacheReadInputTokens: sumSafeCount(base.cacheReadInputTokens, turn.cacheReadInputTokens),
    cacheWriteInputTokens: sumSafeCount(base.cacheWriteInputTokens, turn.cacheWriteInputTokens),
    googlePlacesCalls: sumSafeCount(base.googlePlacesCalls, turn.googlePlacesCalls),
    braveSearchCalls: sumSafeCount(base.braveSearchCalls, turn.braveSearchCalls),
    lambdaDurationMs: sumSafeCount(base.lambdaDurationMs, turn.infra.lambdaDurationMs),
    lambdaRequests: sumSafeCount(base.lambdaRequests, turn.infra.lambdaRequests),
    s3GetOrHeadOps: sumSafeCount(base.s3GetOrHeadOps, turn.infra.s3GetOrHeadOps),
    s3PutOrListOps: sumSafeCount(base.s3PutOrListOps, turn.infra.s3PutOrListOps),
    s3DeleteOps: sumSafeCount(base.s3DeleteOps, turn.infra.s3DeleteOps),
    cloudFrontRequests: sumSafeCount(base.cloudFrontRequests, turn.infra.cloudFrontRequests),
    cloudFrontEgressBytes: sumSafeCount(base.cloudFrontEgressBytes, turn.infra.cloudFrontEgressBytes),
    aiCostNanos,
    toolCostNanos,
    infraCostNanos,
    totalCostNanos,
    aiCostUsd: formatUsd(aiCostNanos),
    toolCostUsd: formatUsd(toolCostNanos),
    infraCostUsd: formatUsd(infraCostNanos),
    totalCostUsd: formatUsd(totalCostNanos),
  };
}

function parseStoredBucket(raw: unknown, label: string): SpendBreakdownBucket {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SpendConfigError(`Stored spend ledger "${label}" must be an object`);
  }
  const b = raw as Record<string, unknown>;
  const turns = assertNonNegativeSafeInteger(b.turns, `${label}.turns`, SpendConfigError);
  const aiCalls = assertNonNegativeSafeInteger(b.aiCalls, `${label}.aiCalls`, SpendConfigError);
  const unmeteredAiCalls = assertNonNegativeSafeInteger(
    b.unmeteredAiCalls,
    `${label}.unmeteredAiCalls`,
    SpendConfigError
  );
  const stalePricedAiCalls = assertNonNegativeSafeInteger(
    b.stalePricedAiCalls,
    `${label}.stalePricedAiCalls`,
    SpendConfigError
  );
  const inputTokens = assertNonNegativeSafeInteger(
    b.inputTokens,
    `${label}.inputTokens`,
    SpendConfigError
  );
  const outputTokens = assertNonNegativeSafeInteger(
    b.outputTokens,
    `${label}.outputTokens`,
    SpendConfigError
  );
  const cacheReadInputTokens = assertNonNegativeSafeInteger(
    b.cacheReadInputTokens,
    `${label}.cacheReadInputTokens`,
    SpendConfigError
  );
  const cacheWriteInputTokens = assertNonNegativeSafeInteger(
    b.cacheWriteInputTokens,
    `${label}.cacheWriteInputTokens`,
    SpendConfigError
  );
  const googlePlacesCalls = assertNonNegativeSafeInteger(
    b.googlePlacesCalls,
    `${label}.googlePlacesCalls`,
    SpendConfigError
  );
  const braveSearchCalls = assertNonNegativeSafeInteger(
    b.braveSearchCalls,
    `${label}.braveSearchCalls`,
    SpendConfigError
  );
  const lambdaDurationMs = assertNonNegativeSafeInteger(
    b.lambdaDurationMs,
    `${label}.lambdaDurationMs`,
    SpendConfigError
  );
  const lambdaRequests = assertNonNegativeSafeInteger(
    b.lambdaRequests,
    `${label}.lambdaRequests`,
    SpendConfigError
  );
  const s3GetOrHeadOps = assertNonNegativeSafeInteger(
    b.s3GetOrHeadOps,
    `${label}.s3GetOrHeadOps`,
    SpendConfigError
  );
  const s3PutOrListOps = assertNonNegativeSafeInteger(
    b.s3PutOrListOps,
    `${label}.s3PutOrListOps`,
    SpendConfigError
  );
  const s3DeleteOps = assertNonNegativeSafeInteger(
    b.s3DeleteOps,
    `${label}.s3DeleteOps`,
    SpendConfigError
  );
  const cloudFrontRequests = assertNonNegativeSafeInteger(
    b.cloudFrontRequests,
    `${label}.cloudFrontRequests`,
    SpendConfigError
  );
  const cloudFrontEgressBytes = assertNonNegativeSafeInteger(
    b.cloudFrontEgressBytes,
    `${label}.cloudFrontEgressBytes`,
    SpendConfigError
  );
  const aiCostNanos = assertNonNegativeSafeInteger(
    b.aiCostNanos,
    `${label}.aiCostNanos`,
    SpendConfigError
  );
  const toolCostNanos = assertNonNegativeSafeInteger(
    b.toolCostNanos,
    `${label}.toolCostNanos`,
    SpendConfigError
  );
  const infraCostNanos = assertNonNegativeSafeInteger(
    b.infraCostNanos,
    `${label}.infraCostNanos`,
    SpendConfigError
  );
  const totalCostNanos = assertNonNegativeSafeInteger(
    b.totalCostNanos,
    `${label}.totalCostNanos`,
    SpendConfigError
  );

  for (const field of ['aiCostUsd', 'toolCostUsd', 'infraCostUsd', 'totalCostUsd'] as const) {
    if (typeof b[field] !== 'string') {
      throw new SpendConfigError(`Stored spend ledger "${label}.${field}" must be a string`);
    }
  }

  return {
    turns,
    aiCalls,
    unmeteredAiCalls,
    stalePricedAiCalls,
    inputTokens,
    outputTokens,
    cacheReadInputTokens,
    cacheWriteInputTokens,
    googlePlacesCalls,
    braveSearchCalls,
    lambdaDurationMs,
    lambdaRequests,
    s3GetOrHeadOps,
    s3PutOrListOps,
    s3DeleteOps,
    cloudFrontRequests,
    cloudFrontEgressBytes,
    aiCostNanos,
    toolCostNanos,
    infraCostNanos,
    totalCostNanos,
    aiCostUsd: b.aiCostUsd as string,
    toolCostUsd: b.toolCostUsd as string,
    infraCostUsd: b.infraCostUsd as string,
    totalCostUsd: b.totalCostUsd as string,
  };
}

function cloneBucketMap(
  source: Record<string, SpendBreakdownBucket>
): Record<string, SpendBreakdownBucket> {
  const result: Record<string, SpendBreakdownBucket> = {};
  for (const [k, v] of Object.entries(source)) {
    if (FORBIDDEN_MAP_KEYS.has(k)) {
      throw new SpendConfigError(`Forbidden key "${k}" in spend ledger bucket map`);
    }
    result[k] = cloneBucket(v);
  }
  return result;
}

function parseBucketMap(
  raw: unknown,
  mapName: string
): Record<string, SpendBreakdownBucket> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SpendConfigError(`Stored spend ledger is missing required "${mapName}" map`);
  }
  const result: Record<string, SpendBreakdownBucket> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (FORBIDDEN_MAP_KEYS.has(k)) {
      throw new SpendConfigError(`Forbidden key "${k}" in stored "${mapName}"`);
    }
    result[k] = parseStoredBucket(v, `${mapName}.${k}`);
  }
  return result;
}

function cloneOperationMap(
  source: Partial<Record<SpendOperation, SpendBreakdownBucket>>
): Partial<Record<SpendOperation, SpendBreakdownBucket>> {
  const result: Partial<Record<SpendOperation, SpendBreakdownBucket>> = {};
  for (const [k, v] of Object.entries(source) as Array<[SpendOperation, SpendBreakdownBucket | undefined]>) {
    if (!VALID_OPERATIONS.has(k)) {
      throw new SpendConfigError(`Invalid operation key "${k}" in spend ledger`);
    }
    if (v !== undefined) {
      result[k] = cloneBucket(v);
    }
  }
  return result;
}

function parseOperationMap(
  raw: unknown
): Partial<Record<SpendOperation, SpendBreakdownBucket>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SpendConfigError('Stored spend ledger is missing required "byOperation" map');
  }
  const result: Partial<Record<SpendOperation, SpendBreakdownBucket>> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (FORBIDDEN_MAP_KEYS.has(k) || !VALID_OPERATIONS.has(k as SpendOperation)) {
      throw new SpendConfigError(`Invalid operation key "${k}" in stored "byOperation"`);
    }
    result[k as SpendOperation] = parseStoredBucket(v, `byOperation.${k}`);
  }
  return result;
}

export interface ApplyTurnOptions {
  now?: () => Date;
  maxLedgerBytes?: number;
}

/**
 * Pure immutable ledger rollup with UTC bucketing, bounded recentTurns, and
 * MAX_LEDGER_BYTES pruning. Never mutates the input ledger.
 */
export function applyTurnToLedger(
  current: UserSpendLedger,
  turn: SpendTurnRecord,
  options?: ApplyTurnOptions
): { ledger: UserSpendLedger; serialized: string } {
  const { utcMonthKey, utcDayKey } = validateTurnRecord(turn);

  const nowDate = options?.now ? options.now() : new Date();
  const maxBytes = options?.maxLedgerBytes ?? MAX_LEDGER_BYTES;

  const byMonth = cloneBucketMap(current.byMonth);
  const byDay = cloneBucketMap(current.byDay);
  const byModel = cloneBucketMap(current.byModel);
  const byOperation = cloneOperationMap(current.byOperation);

  const totals = addTurnToBucket(current.totals, turn);
  byMonth[utcMonthKey] = addTurnToBucket(byMonth[utcMonthKey], turn);
  byDay[utcDayKey] = addTurnToBucket(byDay[utcDayKey], turn);
  byOperation[turn.operation] = addTurnToBucket(byOperation[turn.operation], turn);

  if (turn.aiCalls > 0 && turn.providerId && turn.modelId) {
    const modelKey = `${turn.providerId.trim()}:${turn.modelId.trim()}`;
    byModel[modelKey] = addTurnToBucket(byModel[modelKey], turn);
  }

  const recentTurns = [cloneTurn(turn), ...current.recentTurns.map(cloneTurn)].slice(
    0,
    MAX_RECENT_TURNS
  );

  const next: UserSpendLedger = {
    schemaVersion: 1,
    userEmail: current.userEmail,
    updatedAt: nowDate.toISOString(),
    totals,
    byMonth,
    byDay,
    byModel,
    byOperation,
    recentTurns,
  };

  let serialized = JSON.stringify(next, null, 2);
  if (Buffer.byteLength(serialized, 'utf-8') > maxBytes) {
    next.recentTurns = next.recentTurns.slice(0, PRUNED_RECENT_TURNS);

    const sortedDays = Object.keys(next.byDay).sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
    if (sortedDays.length > PRUNED_BY_DAY_LIMIT) {
      const prunedByDay: Record<string, SpendBreakdownBucket> = {};
      for (const day of sortedDays.slice(0, PRUNED_BY_DAY_LIMIT)) {
        prunedByDay[day] = next.byDay[day];
      }
      next.byDay = prunedByDay;
    }

    serialized = JSON.stringify(next, null, 2);
    while (Buffer.byteLength(serialized, 'utf-8') > maxBytes && next.recentTurns.length > 0) {
      next.recentTurns.pop();
      serialized = JSON.stringify(next, null, 2);
    }
  }

  return { ledger: next, serialized };
}

function parseStoredLedger(rawText: string, expectedUserEmail?: string): UserSpendLedger {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new SpendConfigError(`Stored spend ledger is malformed JSON: ${msg}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SpendConfigError('Stored spend ledger must be a JSON object');
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    throw new SpendConfigError(
      `Unsupported spend ledger schemaVersion: ${String(obj.schemaVersion)}`
    );
  }
  if (!Array.isArray(obj.recentTurns)) {
    throw new SpendConfigError('Stored spend ledger is missing required "recentTurns" array');
  }

  const totals = parseStoredBucket(obj.totals, 'totals');
  const byMonth = parseBucketMap(obj.byMonth, 'byMonth');
  const byDay = parseBucketMap(obj.byDay, 'byDay');
  const byModel = parseBucketMap(obj.byModel, 'byModel');
  const byOperation = parseOperationMap(obj.byOperation);
  const recentTurns = obj.recentTurns.map((entry, idx) => {
    const turn = entry as SpendTurnRecord;
    validateTurnRecord(turn, SpendConfigError);
    if (!turn || typeof turn !== 'object') {
      throw new SpendConfigError(`Stored recentTurns[${idx}] is invalid`);
    }
    return cloneTurn(turn);
  });

  return {
    schemaVersion: 1,
    userEmail:
      typeof obj.userEmail === 'string' && obj.userEmail.trim()
        ? obj.userEmail.trim().toLowerCase()
        : normalizeUserEmail(expectedUserEmail),
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : '',
    totals,
    byMonth,
    byDay,
    byModel,
    byOperation,
    recentTurns,
  };
}

function resolveDefaultLocalSpendDir(): string {
  const cwd = process.cwd();
  const base = path.basename(cwd);
  const root = base === 'route-builder' ? path.resolve(cwd, '..') : cwd;
  return path.resolve(root, 'itineraries/.spend');
}

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    name?: string;
    Code?: string;
    code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  return (
    e.name === 'NoSuchKey' ||
    e.name === 'NotFound' ||
    e.Code === 'NoSuchKey' ||
    e.Code === 'NotFound' ||
    e.code === 'ENOENT' ||
    e.$metadata?.httpStatusCode === 404
  );
}

function isPreconditionFailedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    name?: string;
    Code?: string;
    code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  return (
    e.name === 'PreconditionFailed' ||
    e.Code === 'PreconditionFailed' ||
    e.code === 'PreconditionFailed' ||
    e.name === 'ConditionalRequestConflict' ||
    e.Code === 'ConditionalRequestConflict' ||
    e.$metadata?.httpStatusCode === 412 ||
    e.$metadata?.httpStatusCode === 409
  );
}

async function streamToString(body: unknown): Promise<string> {
  if (!body) return '';
  if (typeof body === 'string') return body;
  if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
    return Buffer.from(body).toString('utf-8');
  }
  const b = body as {
    transformToString?: () => Promise<string>;
    getReader?: () => ReadableStreamDefaultReader<Uint8Array>;
    [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array | string>;
  };
  if (typeof b.transformToString === 'function') {
    return b.transformToString();
  }
  if (typeof b[Symbol.asyncIterator] === 'function') {
    const chunks: Buffer[] = [];
    for await (const chunk of body as AsyncIterable<Uint8Array | string>) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString('utf-8');
  }
  if (typeof b.getReader === 'function') {
    const reader = b.getReader();
    const decoder = new TextDecoder('utf-8');
    let out = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
    return out;
  }
  throw new SpendConfigError('Unsupported S3 response body stream type');
}

export interface LocalSpendLedgerOptions {
  spendDir?: string;
  now?: () => Date;
  defaultLockTimeoutMs?: number;
}

export class LocalSpendLedgerService implements ISpendLedgerService {
  private readonly spendDir: string;
  private readonly now?: () => Date;
  private readonly defaultLockTimeoutMs: number;

  constructor(options: LocalSpendLedgerOptions = {}) {
    this.spendDir = options.spendDir || resolveDefaultLocalSpendDir();
    this.now = options.now;
    this.defaultLockTimeoutMs = options.defaultLockTimeoutMs ?? DEFAULT_SPEND_LOCK_TIMEOUT_MS;
  }

  public getFilePath(userEmail?: string): string {
    const safeEmail = sanitizeEmailForObjectKey(userEmail);
    return path.join(this.spendDir, `${safeEmail}.json`);
  }

  private async readLedgerFile(filePath: string, userEmail?: string): Promise<UserSpendLedger> {
    try {
      const raw = await fs.readFile(filePath, 'utf-8');
      return parseStoredLedger(raw, userEmail);
    } catch (err: unknown) {
      if (isNotFoundError(err)) {
        return createEmptyUserSpendLedger(userEmail);
      }
      throw err;
    }
  }

  async getLedger(userEmail?: string): Promise<UserSpendLedger> {
    const filePath = this.getFilePath(userEmail);
    return KeyedMutex.runExclusive(
      filePath,
      async () => this.readLedgerFile(filePath, userEmail),
      { timeoutMs: this.defaultLockTimeoutMs }
    );
  }

  async recordTurn(
    userEmail: string | undefined,
    turn: SpendTurnRecord,
    options?: RecordTurnOptions
  ): Promise<UserSpendLedger> {
    validateTurnRecord(turn);
    const filePath = this.getFilePath(userEmail);
    const timeoutMs = options?.lockTimeoutMs ?? this.defaultLockTimeoutMs;

    return KeyedMutex.runExclusive(
      filePath,
      async () => {
        await fs.mkdir(this.spendDir, { recursive: true });
        const current = await this.readLedgerFile(filePath, userEmail);
        const { ledger, serialized } = applyTurnToLedger(current, turn, { now: this.now });
        const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
        try {
          await fs.writeFile(tmpPath, serialized, 'utf-8');
          await fs.rename(tmpPath, filePath);
        } catch (err: unknown) {
          await fs.unlink(tmpPath).catch(() => {});
          throw err;
        }
        return ledger;
      },
      { timeoutMs }
    );
  }
}

export interface S3SpendLedgerOptions {
  bucketName?: string;
  s3Client?: S3Client;
  region?: string;
  now?: () => Date;
  defaultLockTimeoutMs?: number;
}

export class S3SpendLedgerService implements ISpendLedgerService {
  private readonly bucketName: string;
  private readonly client: S3Client;
  private readonly now?: () => Date;
  private readonly defaultLockTimeoutMs: number;

  constructor(options: S3SpendLedgerOptions = {}) {
    this.bucketName = options.bucketName || process.env.S3_STORAGE_BUCKET || '';
    if (!this.bucketName) {
      throw new Error(
        'S3SpendLedgerService requires bucketName option or S3_STORAGE_BUCKET environment variable'
      );
    }
    const region = options.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
    this.client = options.s3Client || new S3Client(region ? { region } : {});
    this.now = options.now;
    this.defaultLockTimeoutMs = options.defaultLockTimeoutMs ?? DEFAULT_SPEND_LOCK_TIMEOUT_MS;
  }

  public getObjectKey(userEmail?: string): string {
    const safeEmail = sanitizeEmailForObjectKey(userEmail);
    return `users/${safeEmail}/spend.json`;
  }

  private async readWithEtag(
    key: string,
    userEmail?: string
  ): Promise<{ ledger: UserSpendLedger; etag?: string }> {
    try {
      const res = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucketName,
          Key: key,
        })
      );
      const etag = typeof res.ETag === 'string' && res.ETag.trim() ? res.ETag.trim() : undefined;
      if (!etag) {
        throw new SpendConfigError(`S3 GetObject response for "${key}" is missing required ETag`);
      }
      const text = await streamToString(res.Body);
      return {
        ledger: parseStoredLedger(text, userEmail),
        etag,
      };
    } catch (err: unknown) {
      if (isNotFoundError(err)) {
        return { ledger: createEmptyUserSpendLedger(userEmail), etag: undefined };
      }
      throw err;
    }
  }

  async getLedger(userEmail?: string): Promise<UserSpendLedger> {
    const key = this.getObjectKey(userEmail);
    const { ledger } = await this.readWithEtag(key, userEmail);
    return ledger;
  }

  async recordTurn(
    userEmail: string | undefined,
    turn: SpendTurnRecord,
    options?: RecordTurnOptions
  ): Promise<UserSpendLedger> {
    validateTurnRecord(turn);
    const key = this.getObjectKey(userEmail);
    const timeoutMs = options?.lockTimeoutMs ?? this.defaultLockTimeoutMs;

    return KeyedMutex.runExclusive(
      `${this.bucketName}/${key}`,
      async () => {
        for (let attempt = 0; attempt < MAX_S3_CAS_RETRIES; attempt++) {
          const { ledger: current, etag } = await this.readWithEtag(key, userEmail);
          const { ledger: next, serialized } = applyTurnToLedger(current, turn, { now: this.now });

          const input: PutObjectCommandInput = {
            Bucket: this.bucketName,
            Key: key,
            Body: serialized,
            ContentType: 'application/json',
            ...(etag ? { IfMatch: etag } : { IfNoneMatch: '*' }),
          };

          try {
            await this.client.send(new PutObjectCommand(input));
            return next;
          } catch (err: unknown) {
            if (isPreconditionFailedError(err)) {
              if (attempt < MAX_S3_CAS_RETRIES - 1) {
                continue;
              }
              throw new PreconditionFailedError(
                `Concurrent spend ledger update conflict for "${key}" after ${MAX_S3_CAS_RETRIES} attempts`
              );
            }
            throw err;
          }
        }

        throw new PreconditionFailedError(`Failed to persist spend ledger for "${key}"`);
      },
      { timeoutMs }
    );
  }
}

export interface SpendLedgerServiceOptions extends LocalSpendLedgerOptions, S3SpendLedgerOptions {
  s3Bucket?: string;
}

export class SpendLedgerService implements ISpendLedgerService {
  private readonly delegate: ISpendLedgerService;

  constructor(options: SpendLedgerServiceOptions = {}) {
    const s3Bucket = options.s3Bucket || options.bucketName || process.env.S3_STORAGE_BUCKET;
    if (s3Bucket) {
      this.delegate = new S3SpendLedgerService({
        bucketName: s3Bucket,
        s3Client: options.s3Client,
        region: options.region,
        now: options.now,
        defaultLockTimeoutMs: options.defaultLockTimeoutMs,
      });
    } else {
      this.delegate = new LocalSpendLedgerService({
        spendDir: options.spendDir,
        now: options.now,
        defaultLockTimeoutMs: options.defaultLockTimeoutMs,
      });
    }
  }

  getDelegate(): ISpendLedgerService {
    return this.delegate;
  }

  getLedger(userEmail?: string): Promise<UserSpendLedger> {
    return this.delegate.getLedger(userEmail);
  }

  recordTurn(
    userEmail: string | undefined,
    turn: SpendTurnRecord,
    options?: RecordTurnOptions
  ): Promise<UserSpendLedger> {
    return this.delegate.recordTurn(userEmail, turn, options);
  }
}
