import type { S3Client } from '@aws-sdk/client-s3';
import {
  LocalUserJsonStore,
  S3UserJsonStore,
  type UserJsonDocumentSpec,
} from './userJsonStore.js';
import type { UserSettings, UserSettingsUpdate } from '../types/settings.js';

export const MAX_ENABLED_MODELS = 500;
export const MAX_MODEL_ID_LENGTH = 200;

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

const USER_SETTINGS_SPEC: UserJsonDocumentSpec<UserSettings> = {
  documentName: 'settings',
  resourceLabel: 'settings',
  parse: (rawText) => normalizeStoredSettings(JSON.parse(rawText)),
  createDefault: () => createDefaultUserSettings(),
};

export interface LocalUserSettingsOptions {
  settingsDir?: string;
}

export class LocalUserSettingsService implements IUserSettingsService {
  private readonly store: LocalUserJsonStore<UserSettings>;

  constructor(options: LocalUserSettingsOptions = {}) {
    this.store = new LocalUserJsonStore<UserSettings>({
      spec: USER_SETTINGS_SPEC,
      dir: options.settingsDir,
    });
  }

  async getSettings(userEmail?: string): Promise<UserSettings> {
    return this.store.get(userEmail);
  }

  async updateSettings(
    userEmail: string | undefined,
    patch: UserSettingsUpdate
  ): Promise<UserSettings> {
    const validated = validateUserSettingsUpdate(patch);
    return this.store.update(userEmail, (current) => ({
      doc: mergeSettings(current, validated),
    }));
  }
}

export interface S3UserSettingsOptions {
  bucketName?: string;
  s3Client?: S3Client;
  region?: string;
}

export class S3UserSettingsService implements IUserSettingsService {
  private readonly store: S3UserJsonStore<UserSettings>;

  constructor(options: S3UserSettingsOptions = {}) {
    this.store = new S3UserJsonStore<UserSettings>({
      spec: USER_SETTINGS_SPEC,
      bucketName: options.bucketName,
      s3Client: options.s3Client,
      region: options.region,
      serviceName: 'S3UserSettingsService',
    });
  }

  public getObjectKey(userEmail?: string): string {
    return this.store.getObjectKey(userEmail);
  }

  async getSettings(userEmail?: string): Promise<UserSettings> {
    return this.store.get(userEmail);
  }

  async updateSettings(
    userEmail: string | undefined,
    patch: UserSettingsUpdate
  ): Promise<UserSettings> {
    const validated = validateUserSettingsUpdate(patch);
    return this.store.update(userEmail, (current) => ({
      doc: mergeSettings(current, validated),
    }));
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
