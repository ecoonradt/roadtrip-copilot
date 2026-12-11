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
  PreconditionFailedError,
  sanitizeEmailForObjectKey,
} from './itineraryStorageService.js';
import type { UserSettings, UserSettingsUpdate } from '../types/settings.js';

export const MAX_ENABLED_MODELS = 500;
export const MAX_MODEL_ID_LENGTH = 200;
const MAX_S3_CAS_RETRIES = 4;

export class InvalidSettingsError extends Error {
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'InvalidSettingsError';
  }
}

export interface IUserSettingsService {
  getSettings(userEmail?: string): Promise<UserSettings>;
  updateSettings(userEmail: string | undefined, patch: UserSettingsUpdate): Promise<UserSettings>;
}

export function createDefaultUserSettings(): UserSettings {
  return {
    schemaVersion: 1,
    updatedAt: '',
    enabledModelIds: null,
    scoutModelId: null,
    copywriterModelId: null,
  };
}

function normalizeOptionalModelId(value: unknown, field: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw new InvalidSettingsError(`${field} must be a string or null`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new InvalidSettingsError(`${field} must not be empty`);
  }
  if (trimmed.length > MAX_MODEL_ID_LENGTH) {
    throw new InvalidSettingsError(`${field} must not exceed ${MAX_MODEL_ID_LENGTH} characters`);
  }
  return trimmed;
}

export function validateUserSettingsUpdate(raw: unknown): UserSettingsUpdate {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new InvalidSettingsError('Settings payload must be a JSON object');
  }

  const obj = raw as Record<string, unknown>;
  const update: UserSettingsUpdate = {};

  if (obj.enabledModelIds !== undefined) {
    if (obj.enabledModelIds === null) {
      update.enabledModelIds = null;
    } else if (!Array.isArray(obj.enabledModelIds)) {
      throw new InvalidSettingsError('enabledModelIds must be an array of model IDs or null');
    } else {
      if (obj.enabledModelIds.length > MAX_ENABLED_MODELS) {
        throw new InvalidSettingsError(
          `enabledModelIds must not exceed ${MAX_ENABLED_MODELS} entries`
        );
      }
      const seen = new Set<string>();
      const cleaned: string[] = [];
      for (const item of obj.enabledModelIds) {
        if (typeof item !== 'string') {
          throw new InvalidSettingsError('Each entry in enabledModelIds must be a non-empty string');
        }
        const trimmed = item.trim();
        if (!trimmed) {
          throw new InvalidSettingsError('enabledModelIds must not contain empty model IDs');
        }
        if (trimmed.length > MAX_MODEL_ID_LENGTH) {
          throw new InvalidSettingsError(
            `Model ID in enabledModelIds must not exceed ${MAX_MODEL_ID_LENGTH} characters`
          );
        }
        if (!seen.has(trimmed)) {
          seen.add(trimmed);
          cleaned.push(trimmed);
        }
      }
      if (cleaned.length === 0) {
        throw new InvalidSettingsError('enabledModelIds must contain at least one model ID or be null');
      }
      if (cleaned.length > MAX_ENABLED_MODELS) {
        throw new InvalidSettingsError(
          `enabledModelIds must not exceed ${MAX_ENABLED_MODELS} entries`
        );
      }
      update.enabledModelIds = cleaned;
    }
  }

  const scoutModelId = normalizeOptionalModelId(obj.scoutModelId, 'scoutModelId');
  if (scoutModelId !== undefined) {
    update.scoutModelId = scoutModelId;
  }

  const copywriterModelId = normalizeOptionalModelId(obj.copywriterModelId, 'copywriterModelId');
  if (copywriterModelId !== undefined) {
    update.copywriterModelId = copywriterModelId;
  }

  return update;
}

function normalizeStoredSettings(raw: unknown): UserSettings {
  const defaults = createDefaultUserSettings();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults;
  }
  const obj = raw as Record<string, unknown>;
  let normalizedEnabled: string[] | null = null;
  if (Array.isArray(obj.enabledModelIds)) {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const id of obj.enabledModelIds) {
      if (typeof id !== 'string') continue;
      const trimmed = id.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        list.push(trimmed);
      }
    }
    normalizedEnabled = list.length > 0 ? list : null;
  }

  return {
    schemaVersion: 1,
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : '',
    enabledModelIds: normalizedEnabled,
    scoutModelId:
      typeof obj.scoutModelId === 'string' && obj.scoutModelId.trim().length > 0
        ? obj.scoutModelId.trim()
        : null,
    copywriterModelId:
      typeof obj.copywriterModelId === 'string' && obj.copywriterModelId.trim().length > 0
        ? obj.copywriterModelId.trim()
        : null,
  };
}

function mergeSettings(current: UserSettings, update: UserSettingsUpdate): UserSettings {
  return {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    enabledModelIds:
      update.enabledModelIds !== undefined ? update.enabledModelIds : current.enabledModelIds,
    scoutModelId: update.scoutModelId !== undefined ? update.scoutModelId : current.scoutModelId,
    copywriterModelId:
      update.copywriterModelId !== undefined ? update.copywriterModelId : current.copywriterModelId,
  };
}

function resolveDefaultLocalSettingsDir(): string {
  const cwd = process.cwd();
  const base = path.basename(cwd);
  const root = base === 'route-builder' ? path.resolve(cwd, '..') : cwd;
  return path.resolve(root, 'itineraries/.settings');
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
    e.code === 'ENOENT' ||
    e.$metadata?.httpStatusCode === 404
  );
}

function isPreconditionFailedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return (
    e.name === 'PreconditionFailed' ||
    e.Code === 'PreconditionFailed' ||
    e.$metadata?.httpStatusCode === 412
  );
}

async function streamToString(body: unknown): Promise<string> {
  if (!body) return '';
  if (typeof body === 'string') return body;
  const b = body as {
    transformToString?: () => Promise<string>;
    [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array | string>;
  };
  if (typeof b.transformToString === 'function') {
    return b.transformToString();
  }
  const chunks: Buffer[] = [];
  for await (const chunk of body as AsyncIterable<Uint8Array | string>) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf-8');
}

export interface LocalUserSettingsOptions {
  settingsDir?: string;
}

export class LocalUserSettingsService implements IUserSettingsService {
  private readonly settingsDir: string;

  constructor(options: LocalUserSettingsOptions = {}) {
    this.settingsDir = options.settingsDir || resolveDefaultLocalSettingsDir();
  }

  private getFilePath(userEmail?: string): string {
    const safeEmail = sanitizeEmailForObjectKey(userEmail);
    return path.join(this.settingsDir, `${safeEmail}.json`);
  }

  private async readSettingsFile(filePath: string): Promise<UserSettings> {
    try {
      const raw = await fs.readFile(filePath, 'utf-8');
      return normalizeStoredSettings(JSON.parse(raw));
    } catch (err: unknown) {
      if (isNotFoundError(err)) {
        return createDefaultUserSettings();
      }
      throw err;
    }
  }

  async getSettings(userEmail?: string): Promise<UserSettings> {
    const filePath = this.getFilePath(userEmail);
    return KeyedMutex.runExclusive(filePath, async () => this.readSettingsFile(filePath));
  }

  async updateSettings(
    userEmail: string | undefined,
    patch: UserSettingsUpdate
  ): Promise<UserSettings> {
    const validated = validateUserSettingsUpdate(patch);
    const filePath = this.getFilePath(userEmail);

    return KeyedMutex.runExclusive(filePath, async () => {
      await fs.mkdir(this.settingsDir, { recursive: true });
      const current = await this.readSettingsFile(filePath);
      const next = mergeSettings(current, validated);
      const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
      try {
        await fs.writeFile(tmpPath, JSON.stringify(next, null, 2), 'utf-8');
        await fs.rename(tmpPath, filePath);
      } catch (err: unknown) {
        await fs.unlink(tmpPath).catch(() => {});
        throw err;
      }
      return next;
    });
  }
}

export interface S3UserSettingsOptions {
  bucketName?: string;
  s3Client?: S3Client;
  region?: string;
}

export class S3UserSettingsService implements IUserSettingsService {
  private readonly bucketName: string;
  private readonly client: S3Client;

  constructor(options: S3UserSettingsOptions = {}) {
    this.bucketName = options.bucketName || process.env.S3_STORAGE_BUCKET || '';
    if (!this.bucketName) {
      throw new Error(
        'S3UserSettingsService requires bucketName option or S3_STORAGE_BUCKET environment variable'
      );
    }
    const region = options.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
    this.client = options.s3Client || new S3Client(region ? { region } : {});
  }

  public getObjectKey(userEmail?: string): string {
    const safeEmail = sanitizeEmailForObjectKey(userEmail);
    return `users/${safeEmail}/settings.json`;
  }

  private async readWithEtag(key: string): Promise<{ settings: UserSettings; etag?: string }> {
    try {
      const res = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucketName,
          Key: key,
        })
      );
      const text = await streamToString(res.Body);
      return {
        settings: normalizeStoredSettings(JSON.parse(text)),
        etag: res.ETag,
      };
    } catch (err: unknown) {
      if (isNotFoundError(err)) {
        return { settings: createDefaultUserSettings(), etag: undefined };
      }
      throw err;
    }
  }

  async getSettings(userEmail?: string): Promise<UserSettings> {
    const key = this.getObjectKey(userEmail);
    const { settings } = await this.readWithEtag(key);
    return settings;
  }

  async updateSettings(
    userEmail: string | undefined,
    patch: UserSettingsUpdate
  ): Promise<UserSettings> {
    const validated = validateUserSettingsUpdate(patch);
    const key = this.getObjectKey(userEmail);

    return KeyedMutex.runExclusive(`${this.bucketName}/${key}`, async () => {
      for (let attempt = 0; attempt < MAX_S3_CAS_RETRIES; attempt++) {
        const { settings: current, etag } = await this.readWithEtag(key);
        const next = mergeSettings(current, validated);

        const input: PutObjectCommandInput = {
          Bucket: this.bucketName,
          Key: key,
          Body: JSON.stringify(next, null, 2),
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
              `Concurrent settings update conflict for "${key}" after ${MAX_S3_CAS_RETRIES} attempts`
            );
          }
          throw err;
        }
      }

      throw new PreconditionFailedError(`Failed to persist settings for "${key}"`);
    });
  }
}

export interface UserSettingsServiceOptions extends LocalUserSettingsOptions, S3UserSettingsOptions {
  s3Bucket?: string;
}

export class UserSettingsService implements IUserSettingsService {
  private readonly delegate: IUserSettingsService;

  constructor(options: UserSettingsServiceOptions = {}) {
    const s3Bucket = options.s3Bucket || options.bucketName || process.env.S3_STORAGE_BUCKET;
    if (s3Bucket) {
      this.delegate = new S3UserSettingsService({
        bucketName: s3Bucket,
        s3Client: options.s3Client,
        region: options.region,
      });
    } else {
      this.delegate = new LocalUserSettingsService({
        settingsDir: options.settingsDir,
      });
    }
  }

  getDelegate(): IUserSettingsService {
    return this.delegate;
  }

  getSettings(userEmail?: string): Promise<UserSettings> {
    return this.delegate.getSettings(userEmail);
  }

  updateSettings(userEmail: string | undefined, patch: UserSettingsUpdate): Promise<UserSettings> {
    return this.delegate.updateSettings(userEmail, patch);
  }
}
