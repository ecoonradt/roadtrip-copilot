import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import {
  calculateSpendBillingSummary,
  formatUsd,
  GLOBAL_SERVICE_PRICING,
  roundHalfUpDivide,
  SpendConfigError,
  SpendValueError,
  toSafeNumberNanos,
  type GlobalServicePricingConfig,
} from './spendMath.js';
import {
  DEFAULT_SPEND_LOCK_TIMEOUT_MS,
  type ISpendLedgerService,
} from './spendLedgerService.js';
import { LockTimeoutError } from './userJsonStore.js';
import type {
  AiUsageEvent,
  InfraUsageMetrics,
  SpendEnvironment,
  SpendOperation,
  SpendTurnContext,
  SpendTurnRecord,
  ToolUsageEvent,
  TurnSpendSnapshot,
  TurnStatus,
} from '../types/spend.js';

export const SPEND_LEDGER_LOCK_TIMEOUT_MS = DEFAULT_SPEND_LOCK_TIMEOUT_MS;

export interface SpendLogWriter {
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

export interface SpendTurnContextOptions {
  operation: SpendOperation;
  environment?: SpendEnvironment;
  startedAt?: number;
  now?: () => number;
  pricing?: GlobalServicePricingConfig;
  turnId?: string;
}

export function resolveSpendEnvironment(): SpendEnvironment {
  return process.env.S3_STORAGE_BUCKET ? 'cloud' : 'local';
}

export function resolveTrackedSpendOperation(method: string, url: string): SpendOperation | null {
  const upperMethod = method.toUpperCase();
  if (upperMethod === 'OPTIONS') {
    return null;
  }

  const pathname = url.split('?')[0] ?? url;
  if (upperMethod === 'POST' && pathname === '/api/copilot/generate') {
    return 'copilot_alert';
  }
  if (upperMethod === 'POST' && pathname === '/api/copilot/day-title') {
    return 'copilot_day_title';
  }
  if (
    upperMethod === 'POST' &&
    (pathname === '/api/ai/scout/chat' || pathname === '/api/ai/scout/chat/stream')
  ) {
    return 'scout_chat';
  }
  if ((upperMethod === 'GET' || upperMethod === 'HEAD') && pathname === '/api/itineraries') {
    return 'itinerary_storage';
  }
  if (
    (upperMethod === 'GET' ||
      upperMethod === 'HEAD' ||
      upperMethod === 'POST' ||
      upperMethod === 'DELETE') &&
    pathname.startsWith('/api/itineraries/')
  ) {
    const suffix = pathname.slice('/api/itineraries/'.length);
    if (suffix.length > 0 && !suffix.includes('/')) {
      return 'itinerary_storage';
    }
  }
  return null;
}

function assertNonNegativeCounter(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0 || !Number.isSafeInteger(value)) {
    throw new SpendValueError(`${label} must be a non-negative safe integer: ${value}`);
  }
  return value;
}

export class ActiveSpendTurnContext implements SpendTurnContext {
  public readonly turnId: string;
  public readonly startedAt: number;
  public readonly environment: SpendEnvironment;
  public operation: SpendOperation;
  public email = '';

  private readonly now: () => number;
  private readonly pricing: GlobalServicePricingConfig;

  private aiCalls = 0;
  private unmeteredAiCalls = 0;
  private stalePricedAiCalls = 0;
  private inputTokens = 0;
  private outputTokens = 0;
  private cacheReadInputTokens = 0;
  private cacheWriteInputTokens = 0;
  private aiCostNanosBig = 0n;
  private providerId?: string;
  private modelId?: string;

  private googlePlacesCalls = 0;
  private braveSearchCalls = 0;
  private toolCostNanosBig = 0n;

  private s3GetOrHeadOps = 0;
  private s3PutOrListOps = 0;
  private s3DeleteOps = 0;
  private responseBytes = 0;

  private flushed = false;
  private flushPromise: Promise<SpendTurnRecord | null> | null = null;
  private manualFlush = false;
  private hadError = false;
  private aborted = false;

  constructor(options: SpendTurnContextOptions) {
    this.turnId = options.turnId ?? crypto.randomUUID();
    this.now = options.now ?? (() => Date.now());
    this.startedAt = options.startedAt ?? this.now();
    this.environment = options.environment ?? resolveSpendEnvironment();
    this.operation = options.operation;
    this.pricing = options.pricing ?? GLOBAL_SERVICE_PRICING;
  }

  public setOperation(operation: SpendOperation): void {
    this.operation = operation;
  }

  public setEmail(email: string): void {
    this.email = email.trim().toLowerCase();
  }

  public setManualFlush(manual: boolean): void {
    this.manualFlush = manual;
  }

  public isManualFlush(): boolean {
    return this.manualFlush;
  }

  public isFlushed(): boolean {
    return this.flushed;
  }

  public markError(): void {
    this.hadError = true;
  }

  public hasError(): boolean {
    return this.hadError;
  }

  public markAborted(): void {
    this.aborted = true;
  }

  public isAborted(): boolean {
    return this.aborted;
  }

  public addAiUsage(event: AiUsageEvent): void {
    if (typeof event.providerId !== 'string' || !event.providerId.trim()) {
      throw new SpendValueError('providerId must be a non-empty string');
    }
    if (typeof event.modelId !== 'string' || !event.modelId.trim()) {
      throw new SpendValueError('modelId must be a non-empty string');
    }
    const providerId = event.providerId.trim();
    const modelId = event.modelId.trim();

    const inputTokensDelta = assertNonNegativeCounter(event.inputTokens, 'inputTokens');
    const outputTokensDelta = assertNonNegativeCounter(event.outputTokens, 'outputTokens');
    const cacheReadDelta = assertNonNegativeCounter(
      event.cacheReadInputTokens,
      'cacheReadInputTokens'
    );
    const cacheWriteDelta = assertNonNegativeCounter(
      event.cacheWriteInputTokens,
      'cacheWriteInputTokens'
    );
    const costNanosDelta = assertNonNegativeCounter(event.costNanos, 'costNanos');

    const nextAiCalls = toSafeNumberNanos(BigInt(this.aiCalls) + 1n);
    const nextUnmeteredAiCalls = !event.usageComplete
      ? toSafeNumberNanos(BigInt(this.unmeteredAiCalls) + 1n)
      : this.unmeteredAiCalls;
    const nextStalePricedAiCalls = event.pricingStale
      ? toSafeNumberNanos(BigInt(this.stalePricedAiCalls) + 1n)
      : this.stalePricedAiCalls;
    const nextInputTokens = toSafeNumberNanos(BigInt(this.inputTokens) + BigInt(inputTokensDelta));
    const nextOutputTokens = toSafeNumberNanos(BigInt(this.outputTokens) + BigInt(outputTokensDelta));
    const nextCacheReadInputTokens = toSafeNumberNanos(
      BigInt(this.cacheReadInputTokens) + BigInt(cacheReadDelta)
    );
    const nextCacheWriteInputTokens = toSafeNumberNanos(
      BigInt(this.cacheWriteInputTokens) + BigInt(cacheWriteDelta)
    );
    const nextAiCostNanosBig = this.aiCostNanosBig + BigInt(costNanosDelta);

    this.aiCalls = nextAiCalls;
    this.unmeteredAiCalls = nextUnmeteredAiCalls;
    this.stalePricedAiCalls = nextStalePricedAiCalls;
    this.providerId = providerId;
    this.modelId = modelId;
    this.inputTokens = nextInputTokens;
    this.outputTokens = nextOutputTokens;
    this.cacheReadInputTokens = nextCacheReadInputTokens;
    this.cacheWriteInputTokens = nextCacheWriteInputTokens;
    this.aiCostNanosBig = nextAiCostNanosBig;
  }

  public addToolUsage(event: ToolUsageEvent): void {
    const costNanosDelta = assertNonNegativeCounter(event.costNanos, 'toolCostNanos');
    const isPlaces =
      event.toolName === 'resolve_and_standardize_place' && event.provider === 'google_places';
    const isBrave = event.toolName === 'search_web' && event.provider === 'brave_search';
    if (!isPlaces && !isBrave) {
      throw new SpendValueError(
        `Unsupported or mismatched paid tool usage event: ${String(event.toolName)} / ${String(event.provider)}`
      );
    }

    if (isPlaces) {
      const nextGooglePlacesCalls = toSafeNumberNanos(BigInt(this.googlePlacesCalls) + 1n);
      this.googlePlacesCalls = nextGooglePlacesCalls;
    } else {
      const nextBraveSearchCalls = toSafeNumberNanos(BigInt(this.braveSearchCalls) + 1n);
      this.braveSearchCalls = nextBraveSearchCalls;
    }
    this.toolCostNanosBig += BigInt(costNanosDelta);
  }

  public recordS3GetOrHeadOp(): void {
    this.s3GetOrHeadOps = toSafeNumberNanos(BigInt(this.s3GetOrHeadOps) + 1n);
  }

  public recordS3PutOrListOp(): void {
    this.s3PutOrListOps = toSafeNumberNanos(BigInt(this.s3PutOrListOps) + 1n);
  }

  public recordS3DeleteOp(): void {
    this.s3DeleteOps = toSafeNumberNanos(BigInt(this.s3DeleteOps) + 1n);
  }

  public addResponseBytes(bytes: number): void {
    if (!Number.isFinite(bytes) || bytes <= 0) {
      return;
    }
    const wholeBytes = Math.floor(bytes);
    if (wholeBytes > 0) {
      this.responseBytes = toSafeNumberNanos(BigInt(this.responseBytes) + BigInt(wholeBytes));
    }
  }

  public snapshotInfra(): InfraUsageMetrics {
    const lambdaDurationMs = Math.max(0, Math.round(this.now() - this.startedAt));
    const isCloud = this.environment === 'cloud';

    const lambdaRequests = isCloud ? 1 : 0;
    const cloudFrontRequests = isCloud ? 1 : 0;
    const cloudFrontEgressBytes = isCloud ? this.responseBytes : 0;

    const lambdaComputeNanos = isCloud
      ? roundHalfUpDivide(
          BigInt(lambdaDurationMs) *
            BigInt(this.pricing.lambdaMemoryMb) *
            BigInt(this.pricing.lambdaGbSecondCostNanos),
          1_024_000n
        )
      : 0n;
    const lambdaReqNanos = isCloud ? BigInt(this.pricing.lambdaRequestCostNanos) : 0n;
    const s3Nanos =
      BigInt(this.s3GetOrHeadOps) * BigInt(this.pricing.s3GetOrHeadCostNanos) +
      BigInt(this.s3PutOrListOps) * BigInt(this.pricing.s3PutOrListCostNanos) +
      BigInt(this.s3DeleteOps) * BigInt(this.pricing.s3DeleteCostNanos);
    const cfReqNanos = isCloud ? BigInt(this.pricing.cloudFrontRequestCostNanos) : 0n;
    const cfEgressNanos = isCloud
      ? roundHalfUpDivide(
          BigInt(cloudFrontEgressBytes) * BigInt(this.pricing.cloudFrontEgressPerGiBCostNanos),
          1_073_741_824n
        )
      : 0n;

    const costNanos = toSafeNumberNanos(
      lambdaComputeNanos + lambdaReqNanos + s3Nanos + cfReqNanos + cfEgressNanos
    );

    return {
      lambdaDurationMs,
      lambdaRequests,
      s3GetOrHeadOps: this.s3GetOrHeadOps,
      s3PutOrListOps: this.s3PutOrListOps,
      s3DeleteOps: this.s3DeleteOps,
      cloudFrontRequests,
      cloudFrontEgressBytes,
      costNanos,
    };
  }

  public buildTurnRecord(status: TurnStatus): SpendTurnRecord {
    const infra = this.snapshotInfra();
    const aiCostNanos = toSafeNumberNanos(this.aiCostNanosBig);
    const toolCostNanos = toSafeNumberNanos(this.toolCostNanosBig);
    const infraCostNanos = infra.costNanos;
    const totalCostNanos = toSafeNumberNanos(
      BigInt(aiCostNanos) + BigInt(toolCostNanos) + BigInt(infraCostNanos)
    );

    return {
      turnId: this.turnId,
      timestamp: new Date(this.now()).toISOString(),
      operation: this.operation,
      status,
      ...(this.providerId ? { providerId: this.providerId } : {}),
      ...(this.modelId ? { modelId: this.modelId } : {}),
      aiCalls: this.aiCalls,
      unmeteredAiCalls: this.unmeteredAiCalls,
      stalePricedAiCalls: this.stalePricedAiCalls,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      cacheReadInputTokens: this.cacheReadInputTokens,
      cacheWriteInputTokens: this.cacheWriteInputTokens,
      googlePlacesCalls: this.googlePlacesCalls,
      braveSearchCalls: this.braveSearchCalls,
      infra,
      aiCostNanos,
      toolCostNanos,
      infraCostNanos,
      totalCostNanos,
      totalCostUsd: formatUsd(totalCostNanos),
    };
  }

  public snapshotTurnSpend(recoveryFactor?: string): TurnSpendSnapshot {
    const infra = this.snapshotInfra();
    const aiCostNanos = toSafeNumberNanos(this.aiCostNanosBig);
    const toolCostNanos = toSafeNumberNanos(this.toolCostNanosBig);
    const infraCostNanos = infra.costNanos;
    const rawTotalCostNanos = toSafeNumberNanos(
      BigInt(aiCostNanos) + BigInt(toolCostNanos) + BigInt(infraCostNanos)
    );
    const billing = calculateSpendBillingSummary(
      rawTotalCostNanos,
      recoveryFactor ?? this.pricing.recoveryFactor
    );

    return {
      aiCostNanos,
      toolCostNanos,
      infraCostNanos,
      rawTotalCostNanos,
      bufferCostNanos: billing.bufferCostNanos,
      billedTotalCostNanos: billing.billedTotalCostNanos,
      billedTotalCostUsd: billing.billedTotalCostUsd,
      recoveryFactor: billing.recoveryFactor,
      aiCalls: this.aiCalls,
      unmeteredAiCalls: this.unmeteredAiCalls,
      googlePlacesCalls: this.googlePlacesCalls,
      braveSearchCalls: this.braveSearchCalls,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
    };
  }

  /**
   * Flushes the turn to the spend ledger at most once across finally/onSend/close paths.
   * Never throws: lock timeouts and persistence errors are logged and swallowed so spend
   * recording never crashes a response or masks upstream provider errors.
   */
  public flushOnce(
    status: TurnStatus,
    ledgerService: ISpendLedgerService,
    logger?: SpendLogWriter
  ): Promise<SpendTurnRecord | null> {
    if (this.flushed) {
      return this.flushPromise ?? Promise.resolve(null);
    }
    this.flushed = true;

    if (!this.email) {
      this.flushPromise = Promise.resolve(null);
      return this.flushPromise;
    }

    const effectiveStatus: TurnStatus = this.aborted
      ? 'aborted'
      : status === 'aborted'
      ? 'aborted'
      : this.hadError || status === 'error'
      ? 'error'
      : 'success';

    const email = this.email;

    this.flushPromise = (async (): Promise<SpendTurnRecord | null> => {
      try {
        const record = this.buildTurnRecord(effectiveStatus);
        await ledgerService.recordTurn(email, record, {
          lockTimeoutMs: SPEND_LEDGER_LOCK_TIMEOUT_MS,
        });
        return record;
      } catch (err: unknown) {
        const errName = err instanceof Error ? err.name : 'UnknownError';
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof LockTimeoutError) {
          logger?.warn(
            { err, turnId: this.turnId, operation: this.operation, email },
            `Spend ledger lock timeout after ${SPEND_LEDGER_LOCK_TIMEOUT_MS}ms: ${message}`
          );
        } else if (err instanceof SpendConfigError || err instanceof SpendValueError) {
          logger?.error(
            { err, errName, turnId: this.turnId, operation: this.operation, email },
            `Spend ledger validation/config failure (${errName}): ${message}`
          );
        } else {
          logger?.error(
            { err, turnId: this.turnId, operation: this.operation, email },
            `Failed to persist spend turn record: ${message}`
          );
        }
        return null;
      }
    })();

    return this.flushPromise;
  }
}

const spendTurnStorage = new AsyncLocalStorage<ActiveSpendTurnContext>();

export function runWithSpendTurnContext<T>(
  context: ActiveSpendTurnContext,
  fn: () => T
): T {
  return spendTurnStorage.run(context, fn);
}

export function getActiveSpendTurnContext(): ActiveSpendTurnContext | undefined {
  return spendTurnStorage.getStore();
}
