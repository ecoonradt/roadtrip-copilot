import { describe, it, expect, vi } from 'vitest';
import {
  ActiveSpendTurnContext,
  getActiveSpendTurnContext,
  resolveTrackedSpendOperation,
  runWithSpendTurnContext,
  SPEND_LEDGER_LOCK_TIMEOUT_MS,
} from './spendInfraMeter.js';
import {
  DEFAULT_SPEND_LOCK_TIMEOUT_MS,
  createEmptyUserSpendLedger,
  type ISpendLedgerService,
} from './spendLedgerService.js';
import { LockTimeoutError } from './userJsonStore.js';
import { GLOBAL_SERVICE_PRICING, SpendConfigError, SpendValueError } from './spendMath.js';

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

  it('shares DEFAULT_SPEND_LOCK_TIMEOUT_MS and validates addAiUsage atomically without partial mutation', () => {
    expect(SPEND_LEDGER_LOCK_TIMEOUT_MS).toBe(DEFAULT_SPEND_LOCK_TIMEOUT_MS);

    const ctx = new ActiveSpendTurnContext({
      operation: 'copilot_alert',
      environment: 'local',
    });

    const badEvents = [
      {
        providerId: '',
        modelId: '~anthropic/claude-haiku-latest',
        inputTokens: 10,
        outputTokens: 5,
        cacheReadInputTokens: 0,
        cacheWriteInputTokens: 0,
        costNanos: 100,
        usageComplete: true,
      },
      {
        providerId: 'openrouter',
        modelId: '   ',
        inputTokens: 10,
        outputTokens: 5,
        cacheReadInputTokens: 0,
        cacheWriteInputTokens: 0,
        costNanos: 100,
        usageComplete: true,
      },
      {
        providerId: 'openrouter',
        modelId: '~anthropic/claude-haiku-latest',
        inputTokens: -1,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheWriteInputTokens: 0,
        costNanos: 0,
        usageComplete: true,
      },
      {
        providerId: 'openrouter',
        modelId: '~anthropic/claude-haiku-latest',
        inputTokens: 10,
        outputTokens: 1.5,
        cacheReadInputTokens: 0,
        cacheWriteInputTokens: 0,
        costNanos: 0,
        usageComplete: true,
      },
      {
        providerId: 'openrouter',
        modelId: '~anthropic/claude-haiku-latest',
        inputTokens: 10,
        outputTokens: 5,
        cacheReadInputTokens: -2,
        cacheWriteInputTokens: 0,
        costNanos: 100,
        usageComplete: false,
        pricingStale: true,
      },
      {
        providerId: 'openrouter',
        modelId: '~anthropic/claude-haiku-latest',
        inputTokens: 10,
        outputTokens: 5,
        cacheReadInputTokens: 0,
        cacheWriteInputTokens: -3,
        costNanos: 100,
        usageComplete: false,
        pricingStale: true,
      },
      {
        providerId: 'openrouter',
        modelId: '~anthropic/claude-haiku-latest',
        inputTokens: 10,
        outputTokens: 5,
        cacheReadInputTokens: 0,
        cacheWriteInputTokens: 0,
        costNanos: -5,
        usageComplete: false,
        pricingStale: true,
      },
    ];

    for (const bad of badEvents) {
      expect(() => ctx.addAiUsage(bad)).toThrow(SpendValueError);
    }

    // Atomic: failed validations must leave all counters at zero
    const clean = ctx.buildTurnRecord('success');
    expect(clean.aiCalls).toBe(0);
    expect(clean.unmeteredAiCalls).toBe(0);
    expect(clean.stalePricedAiCalls).toBe(0);
    expect(clean.inputTokens).toBe(0);
    expect(clean.outputTokens).toBe(0);
    expect(clean.cacheReadInputTokens).toBe(0);
    expect(clean.cacheWriteInputTokens).toBe(0);
    expect(clean.aiCostNanos).toBe(0);
    expect(clean.providerId).toBeUndefined();
    expect(clean.modelId).toBeUndefined();

    // Valid multi-call accumulation (including unmetered + stale + cache write tokens)
    ctx.addAiUsage({
      providerId: ' openrouter ',
      modelId: ' ~google/gemini-hydrogen-latest ',
      inputTokens: 100,
      outputTokens: 20,
      cacheReadInputTokens: 15,
      cacheWriteInputTokens: 5,
      costNanos: 1_250,
      pricingStale: true,
      usageComplete: true,
    });
    ctx.addAiUsage({
      providerId: 'openrouter',
      modelId: '~google/gemini-hydrogen-latest',
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheWriteInputTokens: 0,
      costNanos: 0,
      usageComplete: false,
    });

    const afterValid = ctx.buildTurnRecord('success');
    expect(afterValid).toMatchObject({
      providerId: 'openrouter',
      modelId: '~google/gemini-hydrogen-latest',
      aiCalls: 2,
      unmeteredAiCalls: 1,
      stalePricedAiCalls: 1,
      inputTokens: 100,
      outputTokens: 20,
      cacheReadInputTokens: 15,
      cacheWriteInputTokens: 5,
      aiCostNanos: 1_250,
    });
  });

  it('validates addToolUsage pairs and cost atomically and floors addResponseBytes safely', () => {
    const ctx = new ActiveSpendTurnContext({
      operation: 'scout_chat',
      environment: 'cloud',
    });

    expect(() =>
      ctx.addToolUsage({
        toolName: 'search_web',
        provider: 'google_places',
        costNanos: 5_000_000,
      })
    ).toThrow(SpendValueError);

    expect(() =>
      ctx.addToolUsage({
        toolName: 'resolve_and_standardize_place',
        provider: 'brave_search',
        costNanos: 35_000_000,
      })
    ).toThrow(SpendValueError);

    expect(() =>
      ctx.addToolUsage({
        toolName: 'unknown_tool' as 'search_web',
        provider: 'brave_search',
        costNanos: 100,
      })
    ).toThrow(SpendValueError);

    expect(() =>
      ctx.addToolUsage({
        toolName: 'search_web',
        provider: 'brave_search',
        costNanos: -1,
      })
    ).toThrow(SpendValueError);

    expect(() =>
      ctx.addToolUsage({
        toolName: 'resolve_and_standardize_place',
        provider: 'google_places',
        costNanos: 1.25,
      })
    ).toThrow(SpendValueError);

    const zeroSnapshot = ctx.buildTurnRecord('success');
    expect(zeroSnapshot.googlePlacesCalls).toBe(0);
    expect(zeroSnapshot.braveSearchCalls).toBe(0);
    expect(zeroSnapshot.toolCostNanos).toBe(0);

    ctx.addToolUsage({
      toolName: 'resolve_and_standardize_place',
      provider: 'google_places',
      costNanos: 35_000_000,
    });
    ctx.addToolUsage({
      toolName: 'search_web',
      provider: 'brave_search',
      costNanos: 5_000_000,
    });

    ctx.addResponseBytes(-100);
    ctx.addResponseBytes(0);
    ctx.addResponseBytes(Number.NaN);
    ctx.addResponseBytes(Number.POSITIVE_INFINITY);
    ctx.addResponseBytes(10.9);

    const populated = ctx.buildTurnRecord('success');
    expect(populated.googlePlacesCalls).toBe(1);
    expect(populated.braveSearchCalls).toBe(1);
    expect(populated.toolCostNanos).toBe(40_000_000);
    expect(populated.infra.cloudFrontEgressBytes).toBe(10);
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

  it('snapshots buffered turn spend non-destructively without mutating flush state or ledger records', async () => {
    let nowMs = 1_700_000_000_000;
    const ctx = new ActiveSpendTurnContext({
      operation: 'scout_chat',
      environment: 'cloud',
      now: () => nowMs,
      pricing: { ...GLOBAL_SERVICE_PRICING, recoveryFactor: '1.25' },
    });
    ctx.setEmail('driver@example.com');
    ctx.addAiUsage({
      providerId: 'openrouter',
      modelId: '~google/gemini-hydrogen-latest',
      inputTokens: 400,
      outputTokens: 120,
      cacheReadInputTokens: 0,
      cacheWriteInputTokens: 0,
      costNanos: 1_000_000,
      usageComplete: true,
    });
    ctx.addAiUsage({
      providerId: 'openrouter',
      modelId: '~google/gemini-hydrogen-latest',
      inputTokens: 50,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheWriteInputTokens: 0,
      costNanos: 0,
      usageComplete: false,
    });
    ctx.addToolUsage({
      toolName: 'resolve_and_standardize_place',
      provider: 'google_places',
      costNanos: 35_000_000,
    });
    ctx.addToolUsage({
      toolName: 'search_web',
      provider: 'brave_search',
      costNanos: 5_000_000,
    });
    nowMs += 1000;

    // 1000ms cloud Lambda compute (8_334) + 1 Lambda req (200) + 1 CF req (1_000) = 9_534 infra nanos
    // rawTotal = 1_000_000 + 40_000_000 + 9_534 = 41_009_534
    // 1.25x = 51_261_917.5 -> half-up 51_261_918, buffer = 10_252_384
    const snap = ctx.snapshotTurnSpend();
    expect(ctx.isFlushed()).toBe(false);
    expect(snap).toEqual({
      aiCostNanos: 1_000_000,
      toolCostNanos: 40_000_000,
      infraCostNanos: 9_534,
      rawTotalCostNanos: 41_009_534,
      bufferCostNanos: 10_252_384,
      billedTotalCostNanos: 51_261_918,
      billedTotalCostUsd: '0.051261918',
      recoveryFactor: '1.25',
      aiCalls: 2,
      unmeteredAiCalls: 1,
      googlePlacesCalls: 1,
      braveSearchCalls: 1,
      inputTokens: 450,
      outputTokens: 120,
    });

    // Override factor also does not mutate context
    const overrideSnap = ctx.snapshotTurnSpend('1.5');
    expect(overrideSnap.recoveryFactor).toBe('1.5');
    expect(overrideSnap.billedTotalCostNanos).toBe(61_514_301);

    // Persisted record still captures raw list-rate totalCostNanos
    const record = ctx.buildTurnRecord('success');
    expect(record.totalCostNanos).toBe(41_009_534);
    expect(record.totalCostUsd).toBe('0.041009534');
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

  it('enforces TurnStatus precedence and swallows/logs LockTimeoutError, SpendConfigError, SpendValueError, buildTurnRecord overflow, and generic errors cleanly', async () => {
    const warn = vi.fn();
    const error = vi.fn();

    // Status precedence: markAborted > error; markError > success; 'aborted' arg > markError
    const recordedStatuses: string[] = [];
    const statusLedger: ISpendLedgerService = {
      getLedger: vi.fn(),
      recordTurn: vi.fn().mockImplementation(async (_email, turn) => {
        recordedStatuses.push(turn.status);
        return createEmptyUserSpendLedger('driver@example.com');
      }),
    };

    const abortedCtx = new ActiveSpendTurnContext({ operation: 'scout_chat', environment: 'local' });
    abortedCtx.setEmail('driver@example.com');
    abortedCtx.markError();
    abortedCtx.markAborted();
    await abortedCtx.flushOnce('success', statusLedger);

    const errCtx = new ActiveSpendTurnContext({ operation: 'scout_chat', environment: 'local' });
    errCtx.setEmail('driver@example.com');
    errCtx.markError();
    await errCtx.flushOnce('success', statusLedger);

    const argAbortedCtx = new ActiveSpendTurnContext({ operation: 'scout_chat', environment: 'local' });
    argAbortedCtx.setEmail('driver@example.com');
    argAbortedCtx.markError();
    await argAbortedCtx.flushOnce('aborted', statusLedger);

    expect(recordedStatuses).toEqual(['aborted', 'error', 'aborted']);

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

    // buildTurnRecord overflow inside flushOnce never throws synchronously and logs SpendConfigError
    const overflowCtx = new ActiveSpendTurnContext({
      operation: 'copilot_alert',
      environment: 'local',
    });
    overflowCtx.setEmail('driver@example.com');
    overflowCtx.addAiUsage({
      providerId: 'openrouter',
      modelId: '~anthropic/claude-haiku-latest',
      inputTokens: 1,
      outputTokens: 1,
      cacheReadInputTokens: 0,
      cacheWriteInputTokens: 0,
      costNanos: Number.MAX_SAFE_INTEGER,
      usageComplete: true,
    });
    overflowCtx.addAiUsage({
      providerId: 'openrouter',
      modelId: '~anthropic/claude-haiku-latest',
      inputTokens: 1,
      outputTokens: 1,
      cacheReadInputTokens: 0,
      cacheWriteInputTokens: 0,
      costNanos: 1,
      usageComplete: true,
    });
    const unusedRecordTurn = vi.fn();
    const overflowRes = await overflowCtx.flushOnce(
      'success',
      { getLedger: vi.fn(), recordTurn: unusedRecordTurn },
      { warn, error }
    );
    expect(overflowRes).toBeNull();
    expect(unusedRecordTurn).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(4);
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
