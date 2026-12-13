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

export const PRUNED_RECENT_TURNS = 50;
export const PRUNED_BY_DAY_LIMIT = 400;

export const BUCKET_NUMERIC_FIELDS = [
  'turns',
  'aiCalls',
  'unmeteredAiCalls',
  'stalePricedAiCalls',
  'inputTokens',
  'outputTokens',
  'cacheReadInputTokens',
  'cacheWriteInputTokens',
  'googlePlacesCalls',
  'braveSearchCalls',
  'lambdaDurationMs',
  'lambdaRequests',
  's3GetOrHeadOps',
  's3PutOrListOps',
  's3DeleteOps',
  'cloudFrontRequests',
  'cloudFrontEgressBytes',
  'aiCostNanos',
  'toolCostNanos',
  'infraCostNanos',
  'totalCostNanos',
] as const;

export const BUCKET_USD_FIELDS = [
  'aiCostUsd',
  'toolCostUsd',
  'infraCostUsd',
  'totalCostUsd',
] as const;

export type BucketNumericField = (typeof BUCKET_NUMERIC_FIELDS)[number];
export type BucketUsdField = (typeof BUCKET_USD_FIELDS)[number];

// Compile-time check ensuring BUCKET_NUMERIC_FIELDS + BUCKET_USD_FIELDS match SpendBreakdownBucket 1:1
type MissingBucketFields = Exclude<keyof SpendBreakdownBucket, BucketNumericField | BucketUsdField>;
type ExtraBucketFields = Exclude<BucketNumericField | BucketUsdField, keyof SpendBreakdownBucket>;
const assertBucketFieldsExhaustive: [MissingBucketFields, ExtraBucketFields] extends [never, never]
  ? true
  : never = true;
void assertBucketFieldsExhaustive;

const VALID_OPERATIONS: ReadonlySet<SpendOperation> = new Set([
  'copilot_alert',
  'copilot_batch_alerts',
  'copilot_day_title',
  'scout_chat',
  'itinerary_storage',
]);

const VALID_STATUSES: ReadonlySet<TurnStatus> = new Set(['success', 'error', 'aborted']);
const FORBIDDEN_MAP_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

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

export function validateTurnRecord(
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
  const bucket = createEmptySpendBreakdownBucket();

  for (const field of BUCKET_NUMERIC_FIELDS) {
    bucket[field] = assertNonNegativeSafeInteger(b[field], `${label}.${field}`, SpendConfigError);
  }
  for (const field of BUCKET_USD_FIELDS) {
    const val = b[field];
    if (typeof val !== 'string') {
      throw new SpendConfigError(`Stored spend ledger "${label}.${field}" must be a string`);
    }
    bucket[field] = val;
  }

  return bucket;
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
  for (const [k, v] of Object.entries(source) as Array<
    [SpendOperation, SpendBreakdownBucket | undefined]
  >) {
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

export function parseStoredLedger(rawText: string, expectedUserEmail?: string): UserSpendLedger {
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

  if (obj.userEmail !== undefined && typeof obj.userEmail !== 'string') {
    throw new SpendConfigError('Stored spend ledger "userEmail" must be a string');
  }
  const storedEmail =
    typeof obj.userEmail === 'string' && obj.userEmail.trim()
      ? obj.userEmail.trim().toLowerCase()
      : undefined;
  if (expectedUserEmail !== undefined) {
    const normalizedExpected = normalizeUserEmail(expectedUserEmail);
    if (storedEmail !== undefined && storedEmail !== normalizedExpected) {
      throw new SpendConfigError(
        `Stored spend ledger userEmail "${storedEmail}" does not match expected owner "${normalizedExpected}"`
      );
    }
  }

  if (obj.updatedAt !== undefined && typeof obj.updatedAt !== 'string') {
    throw new SpendConfigError('Stored spend ledger "updatedAt" must be a string');
  }
  let updatedAt = '';
  if (typeof obj.updatedAt === 'string' && obj.updatedAt !== '') {
    try {
      parseIsoTimestampToUtcDate(obj.updatedAt);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new SpendConfigError(`Stored spend ledger "updatedAt" is invalid: ${msg}`);
    }
    updatedAt = obj.updatedAt;
  }

  if (!Array.isArray(obj.recentTurns)) {
    throw new SpendConfigError('Stored spend ledger is missing required "recentTurns" array');
  }

  const totals = parseStoredBucket(obj.totals, 'totals');
  const byMonth = parseBucketMap(obj.byMonth, 'byMonth');
  const byDay = parseBucketMap(obj.byDay, 'byDay');
  const byModel = parseBucketMap(obj.byModel, 'byModel');
  const byOperation = parseOperationMap(obj.byOperation);
  const recentTurns = obj.recentTurns.map((entry) => {
    const turn = entry as SpendTurnRecord;
    validateTurnRecord(turn, SpendConfigError);
    return cloneTurn(turn);
  });

  return {
    schemaVersion: 1,
    userEmail:
      storedEmail ??
      (expectedUserEmail !== undefined
        ? normalizeUserEmail(expectedUserEmail)
        : normalizeUserEmail(undefined)),
    updatedAt,
    totals,
    byMonth,
    byDay,
    byModel,
    byOperation,
    recentTurns,
  };
}
