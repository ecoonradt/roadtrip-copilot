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
      process.env.AWS_EC2_METADATA_DISABLED = 'true';
      process.env.AWS_SHARED_CREDENTIALS_FILE = path.join(tempDir, 'missing-credentials');

      const tempConfigFile = path.join(tempDir, 'aws-config.ini');
      await fs.writeFile(
        tempConfigFile,
        '[profile copilot-spend-test]\nregion = eu-west-1\n',
        'utf-8'
      );
      process.env.AWS_CONFIG_FILE = tempConfigFile;
      process.env.AWS_PROFILE = 'copilot-spend-test';
      const s3ConfigRegion = new S3SpendLedgerService({ bucketName: 'my-bucket' });
      const configClient = (s3ConfigRegion as unknown as { client: S3Client }).client;
      expect(await configClient.config.region()).toBe('eu-west-1');

      delete process.env.AWS_PROFILE;
      process.env.AWS_CONFIG_FILE = path.join(tempDir, 'missing-config');
      const s3UnsetRegion = new S3SpendLedgerService({ bucketName: 'my-bucket' });
      const unsetClient = (s3UnsetRegion as unknown as { client: S3Client }).client;
      await expect(unsetClient.config.region()).rejects.toThrow(/Region is missing/);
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

    it('resolves local spendDir with precedence: options.spendDir > SPEND_LEDGER_LOCAL_DIR > itineraries/.spend', () => {
      const envDir = path.join(tempDir, 'env-isolated-spend');
      const explicitDir = path.join(tempDir, 'explicit-spend');

      process.env.SPEND_LEDGER_LOCAL_DIR = envDir;
      const fromExplicit = new LocalSpendLedgerService({ spendDir: explicitDir });
      expect(path.dirname(fromExplicit.getFilePath('a@b.com'))).toBe(path.resolve(explicitDir));

      const fromEnv = new LocalSpendLedgerService();
      expect(path.dirname(fromEnv.getFilePath('a@b.com'))).toBe(path.resolve(envDir));

      delete process.env.SPEND_LEDGER_LOCAL_DIR;
      const fromDefault = new LocalSpendLedgerService();
      const defaultDir = path.dirname(fromDefault.getFilePath('a@b.com'));
      expect(path.basename(defaultDir)).toBe('.spend');
      expect(path.basename(path.dirname(defaultDir))).toBe('itineraries');
    });
  });

  describe('Local Disk Persistence, Caps & On-Disk Pruning', () => {
    it('returns an initialized empty schema v1 ledger when no ledger exists yet', async () => {
      const service = new LocalSpendLedgerService({ spendDir: tempDir });
      const ledger = await service.getLedger('Driver+Test@Example.COM');

      expect(ledger.schemaVersion).toBe(1);
      expect(ledger.userEmail).toBe('driver+test@example.com');
      expect(ledger.totals.turns).toBe(0);
      expect(ledger.totals.totalCostUsd).toBe('0.000000000');
      expect(ledger.recentTurns).toEqual([]);
    });

    it('persists rollups across disk round-trips and enforces 200-turn cap and real 2 MB MAX_LEDGER_BYTES pruning', async () => {
      const service = new LocalSpendLedgerService({
        spendDir: tempDir,
        now: () => new Date('2027-01-05T09:15:00.000Z'),
      });

      const turn = makeTurn({
        turnId: 'disk-1',
        timestamp: '2026-12-10T22:00:00.000-05:00',
        operation: 'scout_chat',
        providerId: 'openrouter',
        modelId: '~google/gemini-hydrogen-latest',
        aiCalls: 1,
        aiCostNanos: 450_000,
        totalCostNanos: 450_000,
        totalCostUsd: '0.000450000',
      });

      const written = await service.recordTurn('driver@example.com', turn);
      const reloaded = await service.getLedger('driver@example.com');
      expect(reloaded).toEqual(written);
      expect(reloaded.byDay['2026-12-11']?.totalCostUsd).toBe('0.000450000');

      // 205 turns -> 200 recentTurns cap on disk
      const capService = new LocalSpendLedgerService({ spendDir: tempDir });
      for (let i = 1; i <= 205; i++) {
        await capService.recordTurn(
          'cap@example.com',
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
      const capped = await capService.getLedger('cap@example.com');
      expect(capped.recentTurns).toHaveLength(200);
      expect(capped.recentTurns[0]?.turnId).toBe('turn-205');
      expect(capped.totals.turns).toBe(205);
      expect(capped.totals.totalCostUsd).toBe('0.000205000');

      // >2 MB seeded ledger -> prunes recentTurns to 50 and byDay to newest 400 on disk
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

      const pruned = await service.recordTurn(
        'heavy@example.com',
        makeTurn({
          turnId: 'latest-turn-2601',
          timestamp: '2027-06-01T12:00:00.000Z',
          operation: 'scout_chat',
          providerId: 'openrouter',
          modelId: '~google/gemini-hydrogen-latest',
          aiCalls: 1,
          aiCostNanos: 400_000,
          totalCostNanos: 400_000,
          totalCostUsd: '0.000400000',
        })
      );
      const writtenBytes = Buffer.byteLength(await fs.readFile(filePath, 'utf-8'), 'utf-8');

      expect(writtenBytes).toBeLessThanOrEqual(MAX_LEDGER_BYTES);
      expect(pruned.recentTurns).toHaveLength(50);
      expect(pruned.recentTurns[0]?.turnId).toBe('latest-turn-2601');
      expect(Object.keys(pruned.byDay)).toHaveLength(400);
      expect(pruned.byDay['2027-06-01']).toBeDefined();
      expect(pruned.byDay['2020-01-01']).toBeUndefined();
      expect(pruned.totals.turns).toBe(2601);
      expect(pruned.totals.totalCostUsd).toBe('0.003000000');
      expect(pruned.byMonth['2025-12']?.turns).toBe(2600);
      expect(pruned.byModel['openrouter:~anthropic/claude-haiku-latest']?.turns).toBe(2600);
      expect(pruned.byOperation.copilot_alert?.turns).toBe(2600);
    });

    it('validates bad turn records with SpendValueError before persisting', async () => {
      const service = new LocalSpendLedgerService({ spendDir: tempDir });
      await expect(
        service.recordTurn('driver@example.com', makeTurn({ turnId: 'bad', aiCalls: -1 }))
      ).rejects.toBeInstanceOf(SpendValueError);
    });
  });

  describe('Local Concurrency, Lock Timeout, Ownership Guard & Corrupt Storage Handling', () => {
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
        JSON.stringify({
          ...createEmptyUserSpendLedger('corrupt@example.com'),
          totals: { ...createEmptySpendBreakdownBucket(), turns: -1 },
        }),
        JSON.stringify({ ...createEmptyUserSpendLedger('corrupt@example.com'), recentTurns: [null] }),
        JSON.stringify({
          ...createEmptyUserSpendLedger('corrupt@example.com'),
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

    it('rejects every corrupt numeric and USD field in a stored bucket with SpendConfigError', async () => {
      const service = new LocalSpendLedgerService({ spendDir: tempDir });
      const filePath = service.getFilePath('fields@example.com');
      const templateBucket = createEmptySpendBreakdownBucket();
      let numericCount = 0;
      let usdCount = 0;

      for (const [field, defaultValue] of Object.entries(templateBucket)) {
        if (typeof defaultValue === 'number') {
          numericCount += 1;
          for (const badValue of [-1, 1.5, '1']) {
            const ledger = createEmptyUserSpendLedger('fields@example.com');
            const corruptTotals: Record<string, unknown> = { ...ledger.totals, [field]: badValue };
            await fs.writeFile(
              filePath,
              JSON.stringify({ ...ledger, totals: corruptTotals }),
              'utf-8'
            );
            await expect(
              service.getLedger('fields@example.com'),
              `getLedger should reject ${field}=${String(badValue)}`
            ).rejects.toBeInstanceOf(SpendConfigError);
            await expect(
              service.recordTurn('fields@example.com', makeTurn({ turnId: `bad-${field}` })),
              `recordTurn should reject ${field}=${String(badValue)}`
            ).rejects.toBeInstanceOf(SpendConfigError);
          }
        } else if (typeof defaultValue === 'string') {
          usdCount += 1;
          const ledger = createEmptyUserSpendLedger('fields@example.com');
          const corruptTotals: Record<string, unknown> = { ...ledger.totals, [field]: 123 };
          await fs.writeFile(
            filePath,
            JSON.stringify({ ...ledger, totals: corruptTotals }),
            'utf-8'
          );
          await expect(
            service.getLedger('fields@example.com'),
            `getLedger should reject non-string ${field}`
          ).rejects.toBeInstanceOf(SpendConfigError);
          await expect(
            service.recordTurn('fields@example.com', makeTurn({ turnId: `bad-${field}` })),
            `recordTurn should reject non-string ${field}`
          ).rejects.toBeInstanceOf(SpendConfigError);
        } else {
          throw new Error(`Unexpected bucket field type for "${field}": ${typeof defaultValue}`);
        }
      }

      expect(numericCount).toBe(21);
      expect(usdCount).toBe(4);
    });

    it('rejects stored ledgers whose userEmail mismatches the owner key in both local and S3 modes without overwriting', async () => {
      const localService = new LocalSpendLedgerService({ spendDir: tempDir });
      const ownerPath = localService.getFilePath('owner@example.com');
      const wrongOwnerJson = JSON.stringify(createEmptyUserSpendLedger('other@example.com'), null, 2);
      await fs.writeFile(ownerPath, wrongOwnerJson, 'utf-8');

      await expect(localService.getLedger('owner@example.com')).rejects.toBeInstanceOf(
        SpendConfigError
      );
      await expect(
        localService.recordTurn('owner@example.com', makeTurn({ turnId: 'mismatch-local' }))
      ).rejects.toBeInstanceOf(SpendConfigError);
      expect(await fs.readFile(ownerPath, 'utf-8')).toBe(wrongOwnerJson);

      const s3Send = vi.fn().mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof GetObjectCommand) {
          return { Body: wrongOwnerJson, ETag: '"etag-wrong-owner"' };
        }
        throw new Error('PutObjectCommand must not run on mismatched userEmail');
      });
      const s3Service = new S3SpendLedgerService({
        bucketName: 'app-data-bucket',
        s3Client: { send: s3Send } as unknown as S3Client,
      });

      await expect(s3Service.getLedger('owner@example.com')).rejects.toBeInstanceOf(
        SpendConfigError
      );
      await expect(
        s3Service.recordTurn('owner@example.com', makeTurn({ turnId: 'mismatch-s3' }))
      ).rejects.toBeInstanceOf(SpendConfigError);
      expect(s3Send.mock.calls.filter(([c]) => c instanceof PutObjectCommand)).toHaveLength(0);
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
