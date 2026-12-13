import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import {
  UserSettingsService,
  LocalUserSettingsService,
  S3UserSettingsService,
  InvalidSettingsError,
  MAX_ENABLED_MODELS,
  validateUserSettingsUpdate,
} from './userSettingsService.js';
import { PreconditionFailedError, S3ItineraryStorageService } from './itineraryStorageService.js';

describe('UserSettingsService', () => {
  const origEnv = { ...process.env };
  let tempDir: string;

  beforeEach(async () => {
    delete process.env.S3_STORAGE_BUCKET;
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-settings-test-'));
  });

  afterEach(async () => {
    process.env = { ...origEnv };
    await fs.rm(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe('Validation & Facade Selection', () => {
    it('selects LocalUserSettingsService when S3_STORAGE_BUCKET is unset and S3UserSettingsService when set', () => {
      const local = new UserSettingsService({ settingsDir: tempDir });
      expect(local.getDelegate()).toBeInstanceOf(LocalUserSettingsService);

      const s3 = new UserSettingsService({
        s3Bucket: 'test-bucket',
        s3Client: { send: vi.fn() } as unknown as S3Client,
      });
      expect(s3.getDelegate()).toBeInstanceOf(S3UserSettingsService);
    });

    it('validates and deduplicates enabledModelIds and rejects empty arrays or invalid types', () => {
      expect(
        validateUserSettingsUpdate({
          enabledModelIds: [' google/gemini-4-hydrogen ', 'google/gemini-4-hydrogen', 'anthropic/claude-haiku-5.5'],
          scoutModelId: ' google/gemini-4-hydrogen ',
          copywriterModelId: null,
        })
      ).toEqual({
        enabledModelIds: ['google/gemini-4-hydrogen', 'anthropic/claude-haiku-5.5'],
        scoutModelId: 'google/gemini-4-hydrogen',
        copywriterModelId: null,
      });

      expect(() => validateUserSettingsUpdate(null)).toThrow(InvalidSettingsError);
      expect(() => validateUserSettingsUpdate({ enabledModelIds: [] })).toThrow(InvalidSettingsError);
      expect(() => validateUserSettingsUpdate({ enabledModelIds: [''] })).toThrow(InvalidSettingsError);
      expect(() => validateUserSettingsUpdate({ scoutModelId: '' })).toThrow(InvalidSettingsError);
      expect(() => validateUserSettingsUpdate({ copywriterModelId: 42 })).toThrow(InvalidSettingsError);
    });
  });

  describe('LocalFileSystem Persistence', () => {
    it('returns default empty settings when no file exists yet and persists partial updates atomically', async () => {
      const service = new LocalUserSettingsService({ settingsDir: tempDir });
      const initial = await service.getSettings('local-dev@localhost');
      expect(initial).toEqual({
        schemaVersion: 1,
        updatedAt: '',
        enabledModelIds: null,
        scoutModelId: null,
        copywriterModelId: null,
      });

      const saved1 = await service.updateSettings('local-dev@localhost', {
        enabledModelIds: ['google/gemini-4-hydrogen', 'anthropic/claude-haiku-5.5'],
        scoutModelId: 'google/gemini-4-hydrogen',
      });
      expect(saved1.enabledModelIds).toEqual([
        'google/gemini-4-hydrogen',
        'anthropic/claude-haiku-5.5',
      ]);
      expect(saved1.scoutModelId).toBe('google/gemini-4-hydrogen');
      expect(saved1.copywriterModelId).toBeNull();
      expect(saved1.updatedAt).toBeTruthy();

      // Partial update preserves enabledModelIds and scoutModelId
      const saved2 = await service.updateSettings('local-dev@localhost', {
        copywriterModelId: 'anthropic/claude-haiku-5.5',
      });
      expect(saved2.enabledModelIds).toEqual([
        'google/gemini-4-hydrogen',
        'anthropic/claude-haiku-5.5',
      ]);
      expect(saved2.scoutModelId).toBe('google/gemini-4-hydrogen');
      expect(saved2.copywriterModelId).toBe('anthropic/claude-haiku-5.5');

      const reloaded = await service.getSettings('local-dev@localhost');
      expect(reloaded).toEqual(saved2);
    });

    it('serializes concurrent local updates via KeyedMutex without losing writes', async () => {
      const service = new LocalUserSettingsService({ settingsDir: tempDir });
      await Promise.all([
        service.updateSettings('driver@example.com', { scoutModelId: 'google/gemini-4-hydrogen' }),
        service.updateSettings('driver@example.com', { copywriterModelId: 'anthropic/claude-haiku-5.5' }),
      ]);

      const final = await service.getSettings('driver@example.com');
      expect(final.scoutModelId).toBe('google/gemini-4-hydrogen');
      expect(final.copywriterModelId).toBe('anthropic/claude-haiku-5.5');
    });
  });

  describe('S3 Conditional Persistence', () => {
    it('shares sanitizeEmailForObjectKey prefix convention with S3ItineraryStorageService', () => {
      const s3Settings = new S3UserSettingsService({
        bucketName: 'my-bucket',
        s3Client: { send: vi.fn() } as unknown as S3Client,
      });
      const s3Itin = new S3ItineraryStorageService({
        bucketName: 'my-bucket',
        s3Client: { send: vi.fn() } as unknown as S3Client,
      });
      const email = 'Driver.One+Tag/Test@Example.COM';
      expect(s3Settings.getObjectKey(email)).toBe(
        `${s3Itin.getUserPrefix(email).replace(/itineraries\/$/, '')}settings.json`
      );
    });

    it('uses IfNoneMatch: "*" on initial creation and retries HTTP 412 with updated IfMatch ETag', async () => {
      let storedBody: string | undefined;
      let storedEtag = '"etag-1"';
      let putCount = 0;

      const s3Send = vi.fn().mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof GetObjectCommand) {
          if (!storedBody) {
            const err = new Error('NoSuchKey');
            (err as { name: string }).name = 'NoSuchKey';
            throw err;
          }
          return {
            Body: storedBody,
            ETag: storedEtag,
          };
        }
        if (cmd instanceof PutObjectCommand) {
          putCount += 1;
          if (putCount === 1) {
            expect(cmd.input.IfNoneMatch).toBe('*');
            storedBody = String(cmd.input.Body);
            return { ETag: storedEtag };
          }
          if (putCount === 2) {
            // Simulate concurrent modification triggering 412 on first retry
            expect(cmd.input.IfMatch).toBe('"etag-1"');
            storedEtag = '"etag-2"';
            const err = new Error('PreconditionFailed');
            (err as { name: string }).name = 'PreconditionFailed';
            throw err;
          }
          expect(cmd.input.IfMatch).toBe('"etag-2"');
          storedBody = String(cmd.input.Body);
          storedEtag = '"etag-3"';
          return { ETag: storedEtag };
        }
        throw new Error('Unexpected S3 command');
      });

      const service = new S3UserSettingsService({
        bucketName: 'app-data-bucket',
        s3Client: { send: s3Send } as unknown as S3Client,
      });

      const first = await service.updateSettings('driver@example.com', {
        enabledModelIds: ['google/gemini-4-hydrogen'],
      });
      expect(first.enabledModelIds).toEqual(['google/gemini-4-hydrogen']);

      const second = await service.updateSettings('driver@example.com', {
        scoutModelId: 'google/gemini-4-hydrogen',
      });
      expect(second.scoutModelId).toBe('google/gemini-4-hydrogen');
      expect(putCount).toBe(3);
    });

    it('throws PreconditionFailedError (412) after exhausting S3 CAS retries', async () => {
      const s3Send = vi.fn().mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof GetObjectCommand) {
          return {
            Body: JSON.stringify({
              schemaVersion: 1,
              updatedAt: '2026-12-11T00:00:00.000Z',
              enabledModelIds: null,
              scoutModelId: null,
              copywriterModelId: null,
            }),
            ETag: '"etag-1"',
          };
        }
        if (cmd instanceof PutObjectCommand) {
          const err = new Error('PreconditionFailed');
          (err as { name: string }).name = 'PreconditionFailed';
          throw err;
        }
        throw new Error('Unexpected S3 command');
      });

      const service = new S3UserSettingsService({
        bucketName: 'app-data-bucket',
        s3Client: { send: s3Send } as unknown as S3Client,
      });

      await expect(
        service.updateSettings('driver@example.com', { scoutModelId: 'google/gemini-4-hydrogen' })
      ).rejects.toBeInstanceOf(PreconditionFailedError);
    });

    it('retries HTTP 409 ConditionalRequestConflict with fresh ETag and throws PreconditionFailedError after 4 attempts', async () => {
      let currentBody = JSON.stringify({
        schemaVersion: 1,
        updatedAt: '2026-12-11T00:00:00.000Z',
        enabledModelIds: null,
        scoutModelId: null,
        copywriterModelId: null,
      });
      let currentEtag = '"etag-initial"';
      let putCount = 0;

      const s3RetrySend = vi.fn().mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof GetObjectCommand) {
          return { Body: currentBody, ETag: currentEtag };
        }
        if (cmd instanceof PutObjectCommand) {
          putCount += 1;
          if (putCount === 1) {
            expect(cmd.input.IfMatch).toBe('"etag-initial"');
            currentBody = JSON.stringify({
              schemaVersion: 1,
              updatedAt: '2026-12-11T00:01:00.000Z',
              enabledModelIds: ['google/gemini-4-hydrogen'],
              scoutModelId: null,
              copywriterModelId: null,
            });
            currentEtag = '"etag-concurrent-409"';
            const err = new Error('ConditionalRequestConflict');
            (err as { name: string }).name = 'ConditionalRequestConflict';
            Object.assign(err, { $metadata: { httpStatusCode: 409 } });
            throw err;
          }
          expect(cmd.input.IfMatch).toBe('"etag-concurrent-409"');
          return { ETag: '"etag-final"' };
        }
        throw new Error('Unexpected S3 command');
      });

      const retryService = new S3UserSettingsService({
        bucketName: 'app-data-bucket',
        s3Client: { send: s3RetrySend } as unknown as S3Client,
      });

      const updated = await retryService.updateSettings('driver@example.com', {
        copywriterModelId: 'anthropic/claude-haiku-5.5',
      });
      expect(putCount).toBe(2);
      expect(updated.enabledModelIds).toEqual(['google/gemini-4-hydrogen']);
      expect(updated.copywriterModelId).toBe('anthropic/claude-haiku-5.5');

      // Repeated 409 conflicts exhaust MAX_S3_CAS_RETRIES (4 PutObject attempts) -> PreconditionFailedError
      const exhaustedSend = vi.fn().mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof GetObjectCommand) {
          return { Body: currentBody, ETag: '"etag-stale"' };
        }
        if (cmd instanceof PutObjectCommand) {
          throw Object.assign(new Error('ConditionalRequestConflict'), {
            Code: 'ConditionalRequestConflict',
            $metadata: { httpStatusCode: 409 },
          });
        }
        throw new Error('Unexpected S3 command');
      });

      const exhaustedService = new S3UserSettingsService({
        bucketName: 'app-data-bucket',
        s3Client: { send: exhaustedSend } as unknown as S3Client,
      });

      await expect(
        exhaustedService.updateSettings('driver@example.com', {
          scoutModelId: 'google/gemini-4-hydrogen',
        })
      ).rejects.toBeInstanceOf(PreconditionFailedError);
      expect(
        exhaustedSend.mock.calls.filter(([c]) => c instanceof PutObjectCommand)
      ).toHaveLength(4);
    });
  });

  describe('Edge cases & cleanup', () => {
    it('rejects oversized enabledModelIds arrays even when full of duplicates', async () => {
      const service = new LocalUserSettingsService({ settingsDir: tempDir });
      const oversizedDuplicates = Array.from(
        { length: MAX_ENABLED_MODELS + 10 },
        () => 'google/gemini-4-hydrogen'
      );

      await expect(
        service.updateSettings('driver@example.com', { enabledModelIds: oversizedDuplicates })
      ).rejects.toBeInstanceOf(InvalidSettingsError);
    });

    it('normalizes stored whitespace, duplicates, and empty arrays to null on read', async () => {
      const filePath = path.join(tempDir, 'driver@example.com.json');
      await fs.writeFile(
        filePath,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: '2026-12-11T00:00:00.000Z',
          enabledModelIds: ['  google/gemini-4-hydrogen ', 'google/gemini-4-hydrogen', ''],
          scoutModelId: '  google/gemini-4-hydrogen  ',
          copywriterModelId: '   ',
        }),
        'utf-8'
      );

      const service = new LocalUserSettingsService({ settingsDir: tempDir });
      const settings = await service.getSettings('driver@example.com');
      expect(settings.enabledModelIds).toEqual(['google/gemini-4-hydrogen']);
      expect(settings.scoutModelId).toBe('google/gemini-4-hydrogen');
      expect(settings.copywriterModelId).toBeNull();

      await fs.writeFile(
        filePath,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: '2026-12-11T00:00:00.000Z',
          enabledModelIds: [],
        }),
        'utf-8'
      );
      const emptyArrayRead = await service.getSettings('driver@example.com');
      expect(emptyArrayRead.enabledModelIds).toBeNull();
    });

    it('cleans up temporary .tmp files if atomic write fails', async () => {
      const writeTargetDir = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-tmp-cleanup-'));
      try {
        await fs.mkdir(path.join(writeTargetDir, 'blocked@example.com.json'), { recursive: true });
        const blockingService = new LocalUserSettingsService({ settingsDir: writeTargetDir });
        await expect(
          blockingService.updateSettings('blocked@example.com', {
            scoutModelId: 'google/gemini-4-hydrogen',
          })
        ).rejects.toThrow();
        const remaining = await fs.readdir(writeTargetDir);
        expect(remaining.filter((f) => f.endsWith('.tmp'))).toEqual([]);
      } finally {
        await fs.rm(writeTargetDir, { recursive: true, force: true });
      }
    });
  });
});
