import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import crypto from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import {
  SpendLedgerService,
  LocalSpendLedgerService,
  S3SpendLedgerService,
  applyTurnToLedger,
  createEmptySpendBreakdownBucket,
  createEmptyUserSpendLedger,
  LockTimeoutError,
  PreconditionFailedError,
  sanitizeEmailForObjectKey,
} from './spendLedgerService.js';
import { SpendConfigError, SpendValueError } from './spendMath.js';
import { KeyedMutex, S3ItineraryStorageService } from './itineraryStorageService.js';
import { MAX_LEDGER_BYTES, type SpendTurnRecord, type UserSpendLedger } from '../types/spend.js';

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

describe('SpendLedgerService', () => {
  const origEnv = { ...process.env };
  let tempDir: string;

  beforeEach(async () => {
    delete process.env.S3_STORAGE_BUCKET;
    delete process.env.AWS_REGION;
    delete process.env.AWS_DEFAULT_REGION;
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-spend-ledger-test-'));
  });

  afterEach(async () => {
    process.env = { ...origEnv };
    await fs.rm(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe('Facade Selection & Object Key Convention', () => {
    it('selects LocalSpendLedgerService when S3_STORAGE_BUCKET is unset and S3SpendLedgerService when set via env or options', () => {
      const local = new SpendLedgerService({ spendDir: tempDir });
      expect(local.getDelegate()).toBeInstanceOf(LocalSpendLedgerService);

      process.env.S3_STORAGE_BUCKET = 'env-spend-bucket';
      const s3FromEnv = new SpendLedgerService({
        s3Client: { send: vi.fn() } as unknown as S3Client,
      });
      expect(s3FromEnv.getDelegate()).toBeInstanceOf(S3SpendLedgerService);
      expect((s3FromEnv.getDelegate() as S3SpendLedgerService).getObjectKey('a@b.com')).toBe(
        'users/a@b.com/spend.json'
      );

      delete process.env.S3_STORAGE_BUCKET;
      const s3FromOpt = new SpendLedgerService({
        s3Bucket: 'test-spend-bucket',
        s3Client: { send: vi.fn() } as unknown as S3Client,
      });
      expect(s3FromOpt.getDelegate()).toBeInstanceOf(S3SpendLedgerService);
    });

    it('throws when S3SpendLedgerService is constructed without a bucket and resolves region without hardcoded us-east-1 fallback', async () => {
      expect(() => new S3SpendLedgerService({ bucketName: '' })).toThrow(/requires bucketName/);

      const s3ExplicitRegion = new S3SpendLedgerService({
        bucketName: 'my-bucket',
        region: 'us-east-2',
      });
      const explicitClient = (s3ExplicitRegion as unknown as { client: S3Client }).client;
      expect(await explicitClient.config.region()).toBe('us-east-2');

      process.env.AWS_REGION = 'eu-central-1';
      const s3EnvRegion = new S3SpendLedgerService({ bucketName: 'my-bucket' });
      const envClient = (s3EnvRegion as unknown as { client: S3Client }).client;
      expect(await envClient.config.region()).toBe('eu-central-1');

      delete process.env.AWS_REGION;
      delete process.env.AWS_DEFAULT_REGION;
      const s3UnsetRegion = new S3SpendLedgerService({ bucketName: 'my-bucket' });
      const unsetClient = (s3UnsetRegion as unknown as { client: S3Client }).client;
      const resolvedOrError = await unsetClient.config.region().catch(() => 'unset');
      expect(resolvedOrError).not.toBe('us-east-1');
    });

    it('agrees with S3ItineraryStorageService object prefixes across mixed-case, +, and non-ASCII emails and prevents traversal in local paths', () => {
      const s3Spend = new S3SpendLedgerService({
        bucketName: 'my-bucket',
        s3Client: { send: vi.fn() } as unknown as S3Client,
      });
      const s3Itin = new S3ItineraryStorageService({
        bucketName: 'my-bucket',
        s3Client: { send: vi.fn() } as unknown as S3Client,
      });
      const localSpend = new LocalSpendLedgerService({ spendDir: tempDir });

      const emails = [
        'Driver.One+Tag/Test@Example.COM',
        'driver_é+test@sub.example.org',
        '../../malicious@domain.com',
      ];
      for (const email of emails) {
        expect(s3Spend.getObjectKey(email)).toBe(
          `${s3Itin.getUserPrefix(email).replace(/itineraries\/$/, '')}spend.json`
        );
      }
      expect(s3Spend.getObjectKey(undefined)).toBe('users/local-dev@localhost/spend.json');
      expect(sanitizeEmailForObjectKey('User+Test@Example.COM')).toBe('user+test@example.com');

      const traversalPath = localSpend.getFilePath('../../malicious@domain.com');
      expect(path.dirname(traversalPath)).toBe(path.resolve(tempDir));
      expect(path.basename(traversalPath)).toBe('..%2F..%2Fmalicious@domain.com.json');
    });
  });

  describe('Rollups, Exact Literals & Size Bounds', () => {
    it('returns an initialized empty schema v1 ledger when no ledger exists yet', async () => {
      const service = new LocalSpendLedgerService({ spendDir: tempDir });
      const ledger = await service.getLedger('Driver+Test@Example.COM');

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

    it('accumulates turns across totals, UTC byMonth/byDay, byModel, byOperation, and error/aborted/unmetered turns with exact literal nanodollar strings', async () => {
      let tick = 0;
      const service = new LocalSpendLedgerService({
        spendDir: tempDir,
        now: () => new Date(Date.UTC(2027, 0, 5, 9, 15, tick++)),
      });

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

      // Turn 2 includes a non-UTC offset crossing midnight into 2026-12-11 UTC and an aborted/unmetered second call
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

      const turn3 = makeTurn({
        turnId: 'turn-3',
        timestamp: '2026-12-31T23:00:00.000-05:00', // 2027-01-01T04:00:00.000Z in UTC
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

      await service.recordTurn('driver@example.com', turn1);
      await service.recordTurn('driver@example.com', turn2);
      const ledger = await service.recordTurn('driver@example.com', turn3);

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
      expect(ledger.byModel['openrouter:~anthropic/claude-haiku-latest']?.totalCostUsd).toBe('0.000509615');
      expect(ledger.byModel['openrouter:~google/gemini-hydrogen-latest']?.totalCostUsd).toBe('0.049272358');

      expect(ledger.byOperation.copilot_alert?.totalCostUsd).toBe('0.000509615');
      expect(ledger.byOperation.scout_chat?.totalCostUsd).toBe('0.049272358');
      expect(ledger.byOperation.itinerary_storage?.totalCostUsd).toBe('0.000009067');

      expect(ledger.recentTurns.map((t) => t.turnId)).toEqual(['turn-3', 'turn-2', 'turn-1']);

      const reloaded = await service.getLedger('driver@example.com');
      expect(reloaded).toEqual(ledger);
    });

    it('caps recentTurns at MAX_RECENT_TURNS (200) newest-first while preserving totals', async () => {
      const service = new LocalSpendLedgerService({ spendDir: tempDir });
      for (let i = 1; i <= 205; i++) {
        await service.recordTurn(
          'driver@example.com',
          makeTurn({
            turnId: `turn-${i}`,
            aiCalls: 1,
            providerId: 'openrouter',
            modelId: '~anthropic/claude-haiku-latest',
            aiCostNanos: 1_000,
            totalCostNanos: 1_000,
            totalCostUsd: '0.000001000',
          })
        );
      }

      const ledger = await service.getLedger('driver@example.com');
      expect(ledger.recentTurns).toHaveLength(200);
      expect(ledger.recentTurns[0]?.turnId).toBe('turn-205');
      expect(ledger.recentTurns[199]?.turnId).toBe('turn-6');
      expect(ledger.totals.turns).toBe(205);
      expect(ledger.totals.aiCostNanos).toBe(205_000);
      expect(ledger.totals.totalCostUsd).toBe('0.000205000');
    });

    it('enforces real 2 MB MAX_LEDGER_BYTES bound by pruning recentTurns to 50 and byDay to 400 while preserving totals/byMonth/byModel/byOperation', async () => {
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

      const filePath = path.join(tempDir, 'heavy@example.com.json');
      const seededJson = JSON.stringify(baseLedger, null, 2);
      expect(Buffer.byteLength(seededJson, 'utf-8')).toBeGreaterThan(MAX_LEDGER_BYTES);
      await fs.writeFile(filePath, seededJson, 'utf-8');

      const service = new LocalSpendLedgerService({ spendDir: tempDir });
      const latestTurn = makeTurn({
        turnId: 'latest-turn-2601',
        timestamp: '2027-06-01T12:00:00.000Z',
        operation: 'scout_chat',
        providerId: 'openrouter',
        modelId: '~google/gemini-hydrogen-latest',
        aiCalls: 1,
        aiCostNanos: 400_000,
        totalCostNanos: 400_000,
        totalCostUsd: '0.000400000',
      });

      const pruned = await service.recordTurn('heavy@example.com', latestTurn);
      const writtenBytes = Buffer.byteLength(await fs.readFile(filePath, 'utf-8'), 'utf-8');

      expect(writtenBytes).toBeLessThanOrEqual(MAX_LEDGER_BYTES);
      expect(pruned.recentTurns).toHaveLength(50);
      expect(pruned.recentTurns[0]?.turnId).toBe('latest-turn-2601');
      expect(Object.keys(pruned.byDay)).toHaveLength(400);
      expect(pruned.byDay['2027-06-01']).toBeDefined();
      expect(pruned.byDay['2020-01-01']).toBeUndefined();

      expect(pruned.totals.turns).toBe(2601);
      expect(pruned.totals.aiCostNanos).toBe(3_000_000);
      expect(pruned.totals.totalCostNanos).toBe(3_000_000);
      expect(pruned.totals.totalCostUsd).toBe('0.003000000');
      expect(pruned.byMonth['2025-12']?.turns).toBe(2600);
      expect(pruned.byMonth['2027-06']?.totalCostUsd).toBe('0.000400000');
      expect(pruned.byModel['openrouter:~anthropic/claude-haiku-latest']?.turns).toBe(2600);
      expect(pruned.byModel['openrouter:~google/gemini-hydrogen-latest']?.turns).toBe(1);
      expect(pruned.byOperation.copilot_alert?.turns).toBe(2600);
      expect(pruned.byOperation.scout_chat?.turns).toBe(1);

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

    it('rejects negative, fractional, NaN, invalid calendar dates, missing model metadata, and mismatched-sum turns with SpendValueError', async () => {
      const service = new LocalSpendLedgerService({ spendDir: tempDir });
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
        await expect(service.recordTurn('driver@example.com', bad)).rejects.toBeInstanceOf(
          SpendValueError
        );
      }
      expect(() => applyTurnToLedger(createEmptyUserSpendLedger('a@b.com'), badTurns[2]!)).toThrow(
        SpendValueError
      );
    });
  });

  describe('Local Concurrency, Lock Timeout & Corrupt Storage Handling', () => {
    it('serializes parallel local recordTurn calls via KeyedMutex without losing writes', async () => {
      const service = new LocalSpendLedgerService({ spendDir: tempDir });
      await Promise.all(
        Array.from({ length: 10 }, (_, idx) =>
          service.recordTurn(
            'concurrent@example.com',
            makeTurn({
              turnId: `parallel-${idx + 1}`,
              aiCalls: 1,
              providerId: 'openrouter',
              modelId: '~anthropic/claude-haiku-latest',
              aiCostNanos: 10_000,
              totalCostNanos: 10_000,
              totalCostUsd: '0.000010000',
            })
          )
        )
      );

      const final = await service.getLedger('concurrent@example.com');
      expect(final.totals.turns).toBe(10);
      expect(final.totals.aiCostNanos).toBe(100_000);
      expect(final.totals.totalCostUsd).toBe('0.000100000');
      expect(final.recentTurns).toHaveLength(10);
    });

    it('cleans up temporary .tmp files when atomic write/rename fails', async () => {
      const targetDir = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-spend-tmp-'));
      try {
        await fs.mkdir(path.join(targetDir, 'blocked@example.com.json'), { recursive: true });
        const service = new LocalSpendLedgerService({ spendDir: targetDir });

        await expect(
          service.recordTurn('blocked@example.com', makeTurn({ turnId: 'blocked-1' }))
        ).rejects.toThrow();

        const entries = await fs.readdir(targetDir);
        expect(entries.filter((name) => name.endsWith('.tmp'))).toEqual([]);
      } finally {
        await fs.rm(targetDir, { recursive: true, force: true });
      }
    });

    it('throws LockTimeoutError when mutex is held beyond lockTimeoutMs', async () => {
      const service = new LocalSpendLedgerService({ spendDir: tempDir, defaultLockTimeoutMs: 50 });
      const lockKey = service.getFilePath('locked@example.com');

      let releaseLock!: () => void;
      const heldPromise = KeyedMutex.runExclusive(
        lockKey,
        () =>
          new Promise<void>((resolve) => {
            releaseLock = resolve;
          })
      );

      try {
        await expect(
          service.recordTurn('locked@example.com', makeTurn({ turnId: 'timed-out' }), {
            lockTimeoutMs: 50,
          })
        ).rejects.toBeInstanceOf(LockTimeoutError);
      } finally {
        releaseLock();
        await heldPromise;
      }
    });

    it('fails loudly on syntax-corrupt and structurally-corrupt stored ledgers', async () => {
      const service = new LocalSpendLedgerService({ spendDir: tempDir });
      const badPayloads = [
        '{not-valid-json',
        JSON.stringify({ schemaVersion: 2, totals: {} }),
        JSON.stringify({ ...createEmptyUserSpendLedger('c@d.com'), totals: { turns: -1 } }),
        JSON.stringify({ ...createEmptyUserSpendLedger('c@d.com'), recentTurns: [null] }),
        JSON.stringify({
          ...createEmptyUserSpendLedger('c@d.com'),
          byOperation: { invalid_op: createEmptySpendBreakdownBucket() },
        }),
      ];

      const filePath = path.join(tempDir, 'corrupt@example.com.json');
      for (const payload of badPayloads) {
        await fs.writeFile(filePath, payload, 'utf-8');
        await expect(service.getLedger('corrupt@example.com')).rejects.toBeInstanceOf(
          SpendConfigError
        );
        await expect(
          service.recordTurn('corrupt@example.com', makeTurn({ turnId: 'after-corrupt' }))
        ).rejects.toBeInstanceOf(SpendConfigError);
      }
    });
  });

  describe('S3 Conditional Persistence, GetLedger, Concurrency & Retry Safety', () => {
    it('supports getLedger() empty initialization, async-iterable/Uint8Array bodies, corrupt S3 rejection, and missing ETag rejection', async () => {
      const s3Missing = vi.fn().mockRejectedValue(
        Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' })
      );
      const serviceMissing = new S3SpendLedgerService({
        bucketName: 'app-data-bucket',
        s3Client: { send: s3Missing } as unknown as S3Client,
      });
      const empty = await serviceMissing.getLedger('First.User+1@Example.COM');
      expect(empty.userEmail).toBe('first.user+1@example.com');
      expect(empty.totals.turns).toBe(0);

      const stored = {
        ...createEmptyUserSpendLedger('stream@example.com'),
        updatedAt: '2026-12-10T12:00:00.000Z',
      };
      const rawJson = JSON.stringify(stored);
      async function* bodyChunks() {
        yield Buffer.from(rawJson.slice(0, 30), 'utf-8');
        yield rawJson.slice(30);
      }
      const s3Stream = vi.fn().mockResolvedValue({ Body: bodyChunks(), ETag: '"etag-stream"' });
      const serviceStream = new S3SpendLedgerService({
        bucketName: 'app-data-bucket',
        s3Client: { send: s3Stream } as unknown as S3Client,
      });
      expect(await serviceStream.getLedger('stream@example.com')).toEqual(stored);

      const s3Buffer = vi.fn().mockResolvedValue({
        Body: Buffer.from(rawJson, 'utf-8'),
        ETag: '"etag-buf"',
      });
      const serviceBuffer = new S3SpendLedgerService({
        bucketName: 'app-data-bucket',
        s3Client: { send: s3Buffer } as unknown as S3Client,
      });
      expect(await serviceBuffer.getLedger('stream@example.com')).toEqual(stored);

      const s3Corrupt = vi.fn().mockResolvedValue({ Body: '{broken', ETag: '"etag-bad"' });
      const serviceCorrupt = new S3SpendLedgerService({
        bucketName: 'app-data-bucket',
        s3Client: { send: s3Corrupt } as unknown as S3Client,
      });
      await expect(serviceCorrupt.getLedger('stream@example.com')).rejects.toBeInstanceOf(
        SpendConfigError
      );

      const s3NoEtag = vi.fn().mockResolvedValue({ Body: rawJson });
      const serviceNoEtag = new S3SpendLedgerService({
        bucketName: 'app-data-bucket',
        s3Client: { send: s3NoEtag } as unknown as S3Client,
      });
      await expect(serviceNoEtag.getLedger('stream@example.com')).rejects.toBeInstanceOf(
        SpendConfigError
      );
    });

    it('uses IfNoneMatch: "*" on creation, handles 412 on creation race, and sends exact IfMatch ETag on 412/409 update retries', async () => {
      const store = new Map<string, { body: string; etag: string }>();
      const putCommands: Array<{ ifMatch?: string; ifNoneMatch?: string }> = [];
      let putAttempts = 0;

      // Independent hand-authored JSON fixture representing a concurrent writer's committed ledger
      const concurrentWriterLiteralLedger: UserSpendLedger = {
        schemaVersion: 1,
        userEmail: 'driver@example.com',
        updatedAt: '2026-12-10T14:21:00.000Z',
        totals: {
          ...createEmptySpendBreakdownBucket(),
          turns: 2,
          aiCalls: 2,
          aiCostNanos: 350_000,
          totalCostNanos: 350_000,
          aiCostUsd: '0.000350000',
          totalCostUsd: '0.000350000',
        },
        byMonth: {
          '2026-12': {
            ...createEmptySpendBreakdownBucket(),
            turns: 2,
            aiCalls: 2,
            aiCostNanos: 350_000,
            totalCostNanos: 350_000,
            aiCostUsd: '0.000350000',
            totalCostUsd: '0.000350000',
          },
        },
        byDay: {
          '2026-12-10': {
            ...createEmptySpendBreakdownBucket(),
            turns: 2,
            aiCalls: 2,
            aiCostNanos: 350_000,
            totalCostNanos: 350_000,
            aiCostUsd: '0.000350000',
            totalCostUsd: '0.000350000',
          },
        },
        byModel: {
          'openrouter:~anthropic/claude-haiku-latest': {
            ...createEmptySpendBreakdownBucket(),
            turns: 2,
            aiCalls: 2,
            aiCostNanos: 350_000,
            totalCostNanos: 350_000,
            aiCostUsd: '0.000350000',
            totalCostUsd: '0.000350000',
          },
        },
        byOperation: {
          copilot_alert: {
            ...createEmptySpendBreakdownBucket(),
            turns: 2,
            aiCalls: 2,
            aiCostNanos: 350_000,
            totalCostNanos: 350_000,
            aiCostUsd: '0.000350000',
            totalCostUsd: '0.000350000',
          },
        },
        recentTurns: [
          makeTurn({
            turnId: 'concurrent-writer-turn',
            aiCalls: 1,
            providerId: 'openrouter',
            modelId: '~anthropic/claude-haiku-latest',
            aiCostNanos: 250_000,
            totalCostNanos: 250_000,
            totalCostUsd: '0.000250000',
          }),
          makeTurn({
            turnId: 's3-turn-1',
            aiCalls: 1,
            providerId: 'openrouter',
            modelId: '~anthropic/claude-haiku-latest',
            aiCostNanos: 100_000,
            totalCostNanos: 100_000,
            totalCostUsd: '0.000100000',
          }),
        ],
      };

      // Separate creation race fixture
      const creationRaceLiteralLedger: UserSpendLedger = {
        ...createEmptyUserSpendLedger('driver@example.com'),
        updatedAt: '2026-12-10T14:19:00.000Z',
        totals: {
          ...createEmptySpendBreakdownBucket(),
          turns: 1,
          aiCalls: 1,
          aiCostNanos: 100_000,
          totalCostNanos: 100_000,
          aiCostUsd: '0.000100000',
          totalCostUsd: '0.000100000',
        },
        byMonth: {
          '2026-12': {
            ...createEmptySpendBreakdownBucket(),
            turns: 1,
            aiCalls: 1,
            aiCostNanos: 100_000,
            totalCostNanos: 100_000,
            aiCostUsd: '0.000100000',
            totalCostUsd: '0.000100000',
          },
        },
        byDay: {
          '2026-12-10': {
            ...createEmptySpendBreakdownBucket(),
            turns: 1,
            aiCalls: 1,
            aiCostNanos: 100_000,
            totalCostNanos: 100_000,
            aiCostUsd: '0.000100000',
            totalCostUsd: '0.000100000',
          },
        },
        byModel: {
          'openrouter:~anthropic/claude-haiku-latest': {
            ...createEmptySpendBreakdownBucket(),
            turns: 1,
            aiCalls: 1,
            aiCostNanos: 100_000,
            totalCostNanos: 100_000,
            aiCostUsd: '0.000100000',
            totalCostUsd: '0.000100000',
          },
        },
        byOperation: {
          copilot_alert: {
            ...createEmptySpendBreakdownBucket(),
            turns: 1,
            aiCalls: 1,
            aiCostNanos: 100_000,
            totalCostNanos: 100_000,
            aiCostUsd: '0.000100000',
            totalCostUsd: '0.000100000',
          },
        },
        recentTurns: [
          makeTurn({
            turnId: 's3-turn-1',
            aiCalls: 1,
            providerId: 'openrouter',
            modelId: '~anthropic/claude-haiku-latest',
            aiCostNanos: 100_000,
            totalCostNanos: 100_000,
            totalCostUsd: '0.000100000',
          }),
        ],
      };

      const s3Send = vi.fn().mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof GetObjectCommand) {
          const key = cmd.input.Key ?? '';
          const entry = store.get(key);
          if (!entry) {
            const err = new Error('NoSuchKey');
            (err as { name: string }).name = 'NoSuchKey';
            throw err;
          }
          return {
            Body: { transformToString: async () => entry.body },
            ETag: entry.etag,
          };
        }
        if (cmd instanceof PutObjectCommand) {
          putAttempts += 1;
          putCommands.push({
            ifMatch: cmd.input.IfMatch,
            ifNoneMatch: cmd.input.IfNoneMatch,
          });
          const key = cmd.input.Key ?? '';
          const body = String(cmd.input.Body);
          const existing = store.get(key);

          // Strict requirement: every PutObject MUST supply one conditional header
          expect(Boolean(cmd.input.IfMatch) !== Boolean(cmd.input.IfNoneMatch)).toBe(true);

          // Put #1: simulate race where another instance created the object concurrently (IfNoneMatch: '*' -> 412)
          if (putAttempts === 1) {
            store.set(key, {
              body: JSON.stringify(creationRaceLiteralLedger),
              etag: '"etag-created-by-peer"',
            });
            const err = new Error('PreconditionFailed');
            (err as { name: string }).name = 'PreconditionFailed';
            throw err;
          }

          // Put #3: simulate 409 ConditionalRequestConflict by concurrent writer updating ETag
          if (putAttempts === 3) {
            store.set(key, {
              body: JSON.stringify(concurrentWriterLiteralLedger),
              etag: '"etag-external"',
            });
            const err = new Error('ConditionalRequestConflict');
            (err as { name: string }).name = 'ConditionalRequestConflict';
            Object.assign(err, { $metadata: { httpStatusCode: 409 } });
            throw err;
          }

          if (cmd.input.IfNoneMatch === '*' && existing) {
            const err = new Error('PreconditionFailed');
            (err as { name: string }).name = 'PreconditionFailed';
            throw err;
          }
          if (cmd.input.IfMatch && (!existing || existing.etag !== cmd.input.IfMatch)) {
            const err = new Error('PreconditionFailed');
            (err as { name: string }).name = 'PreconditionFailed';
            throw err;
          }

          const newEtag = `"${crypto.createHash('md5').update(body).digest('hex').slice(0, 8)}"`;
          store.set(key, { body, etag: newEtag });
          return { ETag: newEtag };
        }
        throw new Error('Unexpected S3 command');
      });

      const service = new S3SpendLedgerService({
        bucketName: 'app-data-bucket',
        s3Client: { send: s3Send } as unknown as S3Client,
      });

      // First call races on creation: Put #1 uses IfNoneMatch: '*', Put #2 retries with IfMatch: '"etag-created-by-peer"'
      const first = await service.recordTurn(
        'driver@example.com',
        makeTurn({
          turnId: 's3-turn-2-creation-winner',
          aiCalls: 1,
          providerId: 'openrouter',
          modelId: '~anthropic/claude-haiku-latest',
          aiCostNanos: 150_000,
          totalCostNanos: 150_000,
          totalCostUsd: '0.000150000',
        })
      );
      expect(putCommands[0]).toEqual({ ifMatch: undefined, ifNoneMatch: '*' });
      expect(putCommands[1]).toEqual({ ifMatch: '"etag-created-by-peer"', ifNoneMatch: undefined });
      expect(first.totals.turns).toBe(2);
      expect(first.totals.totalCostUsd).toBe('0.000250000');

      // Second call races on update: Put #3 hits 409, Put #4 retries with IfMatch: '"etag-external"'
      const afterRetry = await service.recordTurn(
        'driver@example.com',
        makeTurn({
          turnId: 's3-turn-3',
          aiCalls: 1,
          providerId: 'openrouter',
          modelId: '~google/gemini-hydrogen-latest',
          aiCostNanos: 600_000,
          totalCostNanos: 600_000,
          totalCostUsd: '0.000600000',
        })
      );

      expect(putAttempts).toBe(4);
      expect(putCommands[3]).toEqual({ ifMatch: '"etag-external"', ifNoneMatch: undefined });
      expect(afterRetry.totals.turns).toBe(3);
      expect(afterRetry.totals.aiCostNanos).toBe(950_000);
      expect(afterRetry.totals.totalCostUsd).toBe('0.000950000');
      expect(afterRetry.recentTurns.map((t) => t.turnId)).toEqual([
        's3-turn-3',
        'concurrent-writer-turn',
        's3-turn-1',
      ]);
    });

    it('serializes parallel S3 recordTurn calls, enforces S3 LockTimeoutError, validates before S3 calls, and bubbles non-412 errors', async () => {
      const store = new Map<string, { body: string; etag: string }>();
      let seq = 0;
      const s3Send = vi.fn().mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof GetObjectCommand) {
          const entry = store.get(cmd.input.Key ?? '');
          if (!entry) {
            throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
          }
          return { Body: entry.body, ETag: entry.etag };
        }
        if (cmd instanceof PutObjectCommand) {
          const etag = `"etag-${++seq}"`;
          store.set(cmd.input.Key ?? '', { body: String(cmd.input.Body), etag });
          return { ETag: etag };
        }
        throw new Error('Unexpected S3 command');
      });

      const s3Service = new S3SpendLedgerService({
        bucketName: 'app-data-bucket',
        s3Client: { send: s3Send } as unknown as S3Client,
      });

      // Invalid turn must fail pre-lock with zero S3 requests
      await expect(
        s3Service.recordTurn('driver@example.com', makeTurn({ turnId: 'bad', aiCalls: -1 }))
      ).rejects.toBeInstanceOf(SpendValueError);
      expect(s3Send).not.toHaveBeenCalled();

      // Parallel in-process S3 writes serialize via KeyedMutex without losing turns
      await Promise.all(
        Array.from({ length: 5 }, (_, idx) =>
          s3Service.recordTurn(
            'driver@example.com',
            makeTurn({
              turnId: `s3-parallel-${idx + 1}`,
              aiCalls: 1,
              providerId: 'openrouter',
              modelId: '~anthropic/claude-haiku-latest',
              aiCostNanos: 2_000,
              totalCostNanos: 2_000,
              totalCostUsd: '0.000002000',
            })
          )
        )
      );
      const loaded = await s3Service.getLedger('driver@example.com');
      expect(loaded.totals.turns).toBe(5);
      expect(loaded.totals.totalCostUsd).toBe('0.000010000');

      // S3 KeyedMutex timeout throws LockTimeoutError
      const key = s3Service.getObjectKey('locked@example.com');
      let releaseLock!: () => void;
      const heldPromise = KeyedMutex.runExclusive(
        `app-data-bucket/${key}`,
        () =>
          new Promise<void>((resolve) => {
            releaseLock = resolve;
          })
      );
      try {
        await expect(
          s3Service.recordTurn('locked@example.com', makeTurn({ turnId: 's3-timeout' }), {
            lockTimeoutMs: 40,
          })
        ).rejects.toBeInstanceOf(LockTimeoutError);
      } finally {
        releaseLock();
        await heldPromise;
      }

      // 412 exhaustion throws PreconditionFailedError
      const precondSend = vi.fn().mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof GetObjectCommand) {
          return { Body: JSON.stringify(createEmptyUserSpendLedger('driver@example.com')), ETag: '"etag-1"' };
        }
        if (cmd instanceof PutObjectCommand) {
          throw Object.assign(new Error('PreconditionFailed'), {
            name: 'PreconditionFailed',
            $metadata: { httpStatusCode: 412 },
          });
        }
        throw new Error('Unexpected S3 command');
      });
      const retryService = new S3SpendLedgerService({
        bucketName: 'app-data-bucket',
        s3Client: { send: precondSend } as unknown as S3Client,
      });
      await expect(
        retryService.recordTurn('driver@example.com', makeTurn({ turnId: 'exhausted' }))
      ).rejects.toBeInstanceOf(PreconditionFailedError);
      expect(precondSend.mock.calls.filter(([c]) => c instanceof PutObjectCommand)).toHaveLength(4);

      // Non-412 PutObjectCommand error bubbles immediately on first attempt
      const putDeniedSend = vi.fn().mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof GetObjectCommand) {
          throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
        }
        if (cmd instanceof PutObjectCommand) {
          throw Object.assign(new Error('AccessDenied'), { name: 'AccessDenied' });
        }
        throw new Error('Unexpected S3 command');
      });
      const deniedService = new S3SpendLedgerService({
        bucketName: 'app-data-bucket',
        s3Client: { send: putDeniedSend } as unknown as S3Client,
      });
      await expect(
        deniedService.recordTurn('driver@example.com', makeTurn({ turnId: 'denied-put' }))
      ).rejects.toThrow('AccessDenied');
      expect(putDeniedSend.mock.calls.filter(([c]) => c instanceof PutObjectCommand)).toHaveLength(1);
    });
  });
});
