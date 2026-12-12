import { describe, it, expect, vi } from 'vitest';
import {
  ActiveSpendTurnContext,
  getActiveSpendTurnContext,
  resolveTrackedSpendOperation,
  runWithSpendTurnContext,
  SPEND_LEDGER_LOCK_TIMEOUT_MS,
} from './spendInfraMeter.js';
import type { ISpendLedgerService } from './spendLedgerService.js';
import { LockTimeoutError } from './itineraryStorageService.js';
import { createEmptyUserSpendLedger } from './spendLedgerService.js';
import { SpendConfigError, SpendValueError } from './spendMath.js';

describe('spendInfraMeter', () => {
  it('maps tracked API routes to exact SpendOperation values and ignores non-tracked routes', () => {
    expect(resolveTrackedSpendOperation('POST', '/api/copilot/generate')).toBe('copilot_alert');
    expect(resolveTrackedSpendOperation('POST', '/api/copilot/day-title')).toBe('copilot_day_title');
    expect(resolveTrackedSpendOperation('POST', '/api/ai/scout/chat')).toBe('scout_chat');
    expect(resolveTrackedSpendOperation('POST', '/api/ai/scout/chat/stream?x=1')).toBe('scout_chat');
    expect(resolveTrackedSpendOperation('GET', '/api/itineraries')).toBe('itinerary_storage');
    expect(resolveTrackedSpendOperation('HEAD', '/api/itineraries')).toBe('itinerary_storage');
    expect(resolveTrackedSpendOperation('GET', '/api/itineraries/demo.json')).toBe('itinerary_storage');
    expect(resolveTrackedSpendOperation('HEAD', '/api/itineraries/demo.json')).toBe('itinerary_storage');
    expect(resolveTrackedSpendOperation('GET', '/api/itineraries/:filename')).toBe('itinerary_storage');
    expect(resolveTrackedSpendOperation('POST', '/api/itineraries/demo.json')).toBe('itinerary_storage');
    expect(resolveTrackedSpendOperation('DELETE', '/api/itineraries/demo.json')).toBe('itinerary_storage');

    expect(resolveTrackedSpendOperation('POST', '/api/itineraries')).toBeNull();
    expect(resolveTrackedSpendOperation('GET', '/api/itineraries/')).toBeNull();
    expect(resolveTrackedSpendOperation('GET', '/api/itineraries/a/b')).toBeNull();
    expect(resolveTrackedSpendOperation('OPTIONS', '/api/itineraries')).toBeNull();
    expect(resolveTrackedSpendOperation('GET', '/api/health')).toBeNull();
    expect(resolveTrackedSpendOperation('GET', '/api/spend')).toBeNull();
    expect(resolveTrackedSpendOperation('GET', '/api/settings')).toBeNull();
    expect(resolveTrackedSpendOperation('PUT', '/api/settings')).toBeNull();
    expect(resolveTrackedSpendOperation('GET', '/api/ai/status')).toBeNull();
    expect(resolveTrackedSpendOperation('GET', '/api/routing/route')).toBeNull();
  });

  it('throws SpendValueError on negative or non-integer counter inputs', () => {
    const ctx = new ActiveSpendTurnContext({
      operation: 'copilot_alert',
      environment: 'local',
    });

    expect(() =>
      ctx.addAiUsage({
        providerId: 'openrouter',
        modelId: '~anthropic/claude-haiku-latest',
        inputTokens: -1,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheWriteInputTokens: 0,
        costNanos: 0,
        usageComplete: true,
      })
    ).toThrow(SpendValueError);

    expect(() =>
      ctx.addAiUsage({
        providerId: 'openrouter',
        modelId: '~anthropic/claude-haiku-latest',
        inputTokens: 10,
        outputTokens: 1.5,
        cacheReadInputTokens: 0,
        cacheWriteInputTokens: 0,
        costNanos: 0,
        usageComplete: true,
      })
    ).toThrow(SpendValueError);
  });

  it('computes exact cloud infrastructure nanodollars using list rates', () => {
    let nowMs = 1_700_000_000_000;
    const ctx = new ActiveSpendTurnContext({
      operation: 'itinerary_storage',
      environment: 'cloud',
      now: () => nowMs,
    });
    ctx.setEmail('driver@example.com');
    ctx.recordS3GetOrHeadOp();
    ctx.recordS3GetOrHeadOp();
    ctx.recordS3PutOrListOp();
    ctx.recordS3DeleteOp();
    ctx.addResponseBytes(100);

    // Advance 1000 ms
    nowMs += 1000;

    // Hand calculation (default list rates):
    // - Lambda 512MB * 1000ms @ 16_667 nanos/GB-s = 8_334 nanos
    // - Lambda 1 request = 200 nanos
    // - S3 2 GET/HEAD @ 400 = 800 nanos
    // - S3 1 PUT/LIST @ 5_000 = 5_000 nanos
    // - S3 1 DELETE @ 0 = 0 nanos
    // - CloudFront 1 request = 1_000 nanos
    // - CloudFront 100 bytes @ 85_000_000 nanos/GiB = 8 nanos
    // Total = 15_342 nanos -> "0.000015342"
    const record = ctx.buildTurnRecord('success');
    expect(record.infra).toEqual({
      lambdaDurationMs: 1000,
      lambdaRequests: 1,
      s3GetOrHeadOps: 2,
      s3PutOrListOps: 1,
      s3DeleteOps: 1,
      cloudFrontRequests: 1,
      cloudFrontEgressBytes: 100,
      costNanos: 15_342,
    });
    expect(record.infraCostNanos).toBe(15_342);
    expect(record.totalCostNanos).toBe(15_342);
    expect(record.totalCostUsd).toBe('0.000015342');
  });

  it('records zero Lambda and CloudFront requests/egress/costs in local environment', () => {
    let nowMs = 1_700_000_000_000;
    const ctx = new ActiveSpendTurnContext({
      operation: 'copilot_alert',
      environment: 'local',
      now: () => nowMs,
    });
    ctx.setEmail('local-dev@localhost');
    ctx.addResponseBytes(4096);
    ctx.addAiUsage({
      providerId: 'openrouter',
      modelId: '~anthropic/claude-haiku-latest',
      inputTokens: 100,
      outputTokens: 25,
      cacheReadInputTokens: 0,
      cacheWriteInputTokens: 0,
      costNanos: 250_000,
      usageComplete: true,
    });

    nowMs += 1000;

    const record = ctx.buildTurnRecord('success');
    expect(record.infra).toEqual({
      lambdaDurationMs: 1000,
      lambdaRequests: 0,
      s3GetOrHeadOps: 0,
      s3PutOrListOps: 0,
      s3DeleteOps: 0,
      cloudFrontRequests: 0,
      cloudFrontEgressBytes: 0,
      costNanos: 0,
    });
    expect(record.aiCostNanos).toBe(250_000);
    expect(record.infraCostNanos).toBe(0);
    expect(record.totalCostNanos).toBe(250_000);
    expect(record.totalCostUsd).toBe('0.000250000');
  });

  it('flushes at most once across concurrent or sequential callers and skips unauthenticated turns', async () => {
    const recordTurn = vi.fn().mockResolvedValue(createEmptyUserSpendLedger('driver@example.com'));
    const ledgerService: ISpendLedgerService = {
      getLedger: vi.fn(),
      recordTurn,
    };

    const unauthCtx = new ActiveSpendTurnContext({
      operation: 'scout_chat',
      environment: 'local',
    });
    expect(await unauthCtx.flushOnce('success', ledgerService)).toBeNull();
    expect(recordTurn).not.toHaveBeenCalled();

    const ctx = new ActiveSpendTurnContext({
      operation: 'scout_chat',
      environment: 'cloud',
    });
    ctx.setEmail('Driver@Example.COM');

    const [first, second] = await Promise.all([
      ctx.flushOnce('aborted', ledgerService),
      ctx.flushOnce('success', ledgerService),
    ]);
    const third = await ctx.flushOnce('error', ledgerService);

    expect(recordTurn).toHaveBeenCalledTimes(1);
    expect(recordTurn.mock.calls[0]?.[0]).toBe('driver@example.com');
    expect(recordTurn.mock.calls[0]?.[1].status).toBe('aborted');
    expect(recordTurn.mock.calls[0]?.[2]).toEqual({ lockTimeoutMs: SPEND_LEDGER_LOCK_TIMEOUT_MS });
    expect(first?.turnId).toBe(ctx.turnId);
    expect(second?.turnId).toBe(ctx.turnId);
    expect(third?.turnId).toBe(ctx.turnId);
  });

  it('swallows and logs LockTimeoutError, SpendConfigError, SpendValueError, and generic errors cleanly', async () => {
    const warn = vi.fn();
    const error = vi.fn();

    for (const thrown of [
      new LockTimeoutError('lock busy'),
      new SpendConfigError('bad config'),
      new SpendValueError('bad value'),
      new Error('network glitch'),
    ]) {
      const ctx = new ActiveSpendTurnContext({
        operation: 'copilot_day_title',
        environment: 'cloud',
      });
      ctx.setEmail('driver@example.com');
      const ledgerService: ISpendLedgerService = {
        getLedger: vi.fn(),
        recordTurn: vi.fn().mockRejectedValue(thrown),
      };

      const res = await ctx.flushOnce('success', ledgerService, { warn, error });
      expect(res).toBeNull();
    }

    expect(warn).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(3);
  });

  it('isolates AsyncLocalStorage stores across concurrent async flows', async () => {
    const ctxA = new ActiveSpendTurnContext({ operation: 'itinerary_storage', environment: 'cloud' });
    const ctxB = new ActiveSpendTurnContext({ operation: 'itinerary_storage', environment: 'cloud' });

    await Promise.all([
      runWithSpendTurnContext(ctxA, async () => {
        getActiveSpendTurnContext()?.recordS3GetOrHeadOp();
        await new Promise((r) => setTimeout(r, 15));
        getActiveSpendTurnContext()?.recordS3GetOrHeadOp();
      }),
      runWithSpendTurnContext(ctxB, async () => {
        getActiveSpendTurnContext()?.recordS3PutOrListOp();
        await new Promise((r) => setTimeout(r, 5));
      }),
    ]);

    expect(ctxA.snapshotInfra().s3GetOrHeadOps).toBe(2);
    expect(ctxA.snapshotInfra().s3PutOrListOps).toBe(0);
    expect(ctxB.snapshotInfra().s3GetOrHeadOps).toBe(0);
    expect(ctxB.snapshotInfra().s3PutOrListOps).toBe(1);
  });
});
