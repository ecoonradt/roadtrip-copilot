import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import {
  formatUsd,
  GLOBAL_SERVICE_PRICING,
  roundHalfUpDivide,
  SpendValueError,
  toSafeNumberNanos,
  type GlobalServicePricingConfig,
} from './spendMath.js';
import type { ISpendLedgerService } from './spendLedgerService.js';
import type {
  AiUsageEvent,
  InfraUsageMetrics,
  SpendEnvironment,
  SpendOperation,
  SpendTurnContext,
  SpendTurnRecord,
  ToolUsageEvent,
  TurnStatus,
} from '../types/spend.js';

export const SPEND_LEDGER_LOCK_TIMEOUT_MS = 2000;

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
    this.aiCalls = toSafeNumberNanos(BigInt(this.aiCalls) + 1n);
    if (!event.usageComplete) {
      this.unmeteredAiCalls = toSafeNumberNanos(BigInt(this.unmeteredAiCalls) + 1n);
    }
    if (event.pricingStale) {
      this.stalePricedAiCalls = toSafeNumberNanos(BigInt(this.stalePricedAiCalls) + 1n);
    }
    if (typeof event.providerId === 'string' && event.providerId.trim()) {
      this.providerId = event.providerId.trim();
    }
    if (typeof event.modelId === 'string' && event.modelId.trim()) {
      this.modelId = event.modelId.trim();
    }
    this.inputTokens = toSafeNumberNanos(
      BigInt(this.inputTokens) + BigInt(assertNonNegativeCounter(event.inputTokens, 'inputTokens'))
    );
    this.outputTokens = toSafeNumberNanos(
      BigInt(this.outputTokens) + BigInt(assertNonNegativeCounter(event.outputTokens, 'outputTokens'))
    );
    this.cacheReadInputTokens = toSafeNumberNanos(
      BigInt(this.cacheReadInputTokens) +
        BigInt(assertNonNegativeCounter(event.cacheReadInputTokens, 'cacheReadInputTokens'))
    );
    this.cacheWriteInputTokens = toSafeNumberNanos(
      BigInt(this.cacheWriteInputTokens) +
        BigInt(assertNonNegativeCounter(event.cacheWriteInputTokens, 'cacheWriteInputTokens'))
    );
    this.aiCostNanosBig += BigInt(assertNonNegativeCounter(event.costNanos, 'costNanos'));
  }

  public addToolUsage(event: ToolUsageEvent): void {
    if (event.toolName === 'resolve_and_standardize_place' || event.provider === 'google_places') {
      this.googlePlacesCalls = toSafeNumberNanos(BigInt(this.googlePlacesCalls) + 1n);
    } else if (event.toolName === 'search_web' || event.provider === 'brave_search') {
      this.braveSearchCalls = toSafeNumberNanos(BigInt(this.braveSearchCalls) + 1n);
    }
    this.toolCostNanosBig += BigInt(assertNonNegativeCounter(event.costNanos, 'toolCostNanos'));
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

    const record = this.buildTurnRecord(effectiveStatus);
    const email = this.email;

    this.flushPromise = (async (): Promise<SpendTurnRecord | null> => {
      try {
        await ledgerService.recordTurn(email, record, {
          lockTimeoutMs: SPEND_LEDGER_LOCK_TIMEOUT_MS,
        });
        return record;
      } catch (err: unknown) {
        const errName = err instanceof Error ? err.name : 'UnknownError';
        const message = err instanceof Error ? err.message : String(err);
        if (errName === 'LockTimeoutError') {
          logger?.warn(
            { err, turnId: record.turnId, operation: record.operation, email },
            `Spend ledger lock timeout after ${SPEND_LEDGER_LOCK_TIMEOUT_MS}ms: ${message}`
          );
        } else if (errName === 'SpendConfigError' || errName === 'SpendValueError') {
          logger?.error(
            { err, errName, turnId: record.turnId, operation: record.operation, email },
            `Spend ledger validation/config failure (${errName}): ${message}`
          );
        } else {
          logger?.error(
            { err, turnId: record.turnId, operation: record.operation, email },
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
