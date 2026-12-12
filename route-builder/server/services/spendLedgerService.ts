import * as path from 'node:path';
import type { S3Client } from '@aws-sdk/client-s3';
import {
  LocalUserJsonStore,
  LockTimeoutError,
  MAX_S3_CAS_RETRIES,
  PreconditionFailedError,
  S3UserJsonStore,
  sanitizeEmailForObjectKey,
  type UserJsonDocumentSpec,
} from './userJsonStore.js';
import {
  applyTurnToLedger,
  BUCKET_NUMERIC_FIELDS,
  BUCKET_USD_FIELDS,
  createEmptySpendBreakdownBucket,
  createEmptyUserSpendLedger,
  normalizeUserEmail,
  parseStoredLedger,
  PRUNED_BY_DAY_LIMIT,
  PRUNED_RECENT_TURNS,
  validateTurnRecord,
  type ApplyTurnOptions,
  type BucketNumericField,
  type BucketUsdField,
} from './spendLedger.js';
import { SpendConfigError } from './spendMath.js';
import type { SpendTurnRecord, UserSpendLedger } from '../types/spend.js';

export {
  applyTurnToLedger,
  BUCKET_NUMERIC_FIELDS,
  BUCKET_USD_FIELDS,
  createEmptySpendBreakdownBucket,
  createEmptyUserSpendLedger,
  LockTimeoutError,
  MAX_S3_CAS_RETRIES,
  normalizeUserEmail,
  parseStoredLedger,
  PreconditionFailedError,
  PRUNED_BY_DAY_LIMIT,
  PRUNED_RECENT_TURNS,
  sanitizeEmailForObjectKey,
  validateTurnRecord,
  type ApplyTurnOptions,
  type BucketNumericField,
  type BucketUsdField,
};

export const DEFAULT_SPEND_LOCK_TIMEOUT_MS = 2000;

export interface RecordTurnOptions {
  lockTimeoutMs?: number;
}

export interface ISpendLedgerService {
  getLedger(userEmail?: string): Promise<UserSpendLedger>;
  recordTurn(
    userEmail: string | undefined,
    turn: SpendTurnRecord,
    options?: RecordTurnOptions
  ): Promise<UserSpendLedger>;
}

const SPEND_LEDGER_SPEC: UserJsonDocumentSpec<UserSpendLedger> = {
  documentName: 'spend',
  resourceLabel: 'spend ledger',
  parse: (rawText, userEmail) => parseStoredLedger(rawText, normalizeUserEmail(userEmail)),
  createDefault: (userEmail) => createEmptyUserSpendLedger(userEmail),
  createStorageError: (msg) => new SpendConfigError(msg),
};

export interface LocalSpendLedgerOptions {
  spendDir?: string;
  now?: () => Date;
  defaultLockTimeoutMs?: number;
}

export class LocalSpendLedgerService implements ISpendLedgerService {
  private readonly store: LocalUserJsonStore<UserSpendLedger>;
  private readonly now?: () => Date;

  constructor(options: LocalSpendLedgerOptions = {}) {
    this.now = options.now;
    const configuredDir = process.env.SPEND_LEDGER_LOCAL_DIR?.trim();
    const spendDir = options.spendDir || (configuredDir ? path.resolve(configuredDir) : undefined);
    this.store = new LocalUserJsonStore<UserSpendLedger>({
      spec: SPEND_LEDGER_SPEC,
      dir: spendDir,
      defaultLockTimeoutMs: options.defaultLockTimeoutMs ?? DEFAULT_SPEND_LOCK_TIMEOUT_MS,
    });
  }

  public getFilePath(userEmail?: string): string {
    return this.store.getFilePath(userEmail);
  }

  async getLedger(userEmail?: string): Promise<UserSpendLedger> {
    return this.store.get(userEmail);
  }

  async recordTurn(
    userEmail: string | undefined,
    turn: SpendTurnRecord,
    options?: RecordTurnOptions
  ): Promise<UserSpendLedger> {
    validateTurnRecord(turn);
    return this.store.update(
      userEmail,
      (current) => {
        const { ledger, serialized } = applyTurnToLedger(current, turn, { now: this.now });
        return { doc: ledger, serialized };
      },
      options
    );
  }
}

export interface S3SpendLedgerOptions {
  bucketName?: string;
  s3Client?: S3Client;
  region?: string;
  now?: () => Date;
  defaultLockTimeoutMs?: number;
}

export class S3SpendLedgerService implements ISpendLedgerService {
  private readonly store: S3UserJsonStore<UserSpendLedger>;
  /** @internal Exposed for region-resolution tests without adding a public SDK escape hatch. */
  readonly client: S3Client;
  private readonly now?: () => Date;

  constructor(options: S3SpendLedgerOptions = {}) {
    this.now = options.now;
    this.store = new S3UserJsonStore<UserSpendLedger>({
      spec: SPEND_LEDGER_SPEC,
      bucketName: options.bucketName,
      s3Client: options.s3Client,
      region: options.region,
      defaultLockTimeoutMs: options.defaultLockTimeoutMs ?? DEFAULT_SPEND_LOCK_TIMEOUT_MS,
      serviceName: 'S3SpendLedgerService',
    });
    this.client = this.store.client;
  }

  public getObjectKey(userEmail?: string): string {
    return this.store.getObjectKey(userEmail);
  }

  async getLedger(userEmail?: string): Promise<UserSpendLedger> {
    return this.store.get(userEmail);
  }

  async recordTurn(
    userEmail: string | undefined,
    turn: SpendTurnRecord,
    options?: RecordTurnOptions
  ): Promise<UserSpendLedger> {
    validateTurnRecord(turn);
    return this.store.update(
      userEmail,
      (current) => {
        const { ledger, serialized } = applyTurnToLedger(current, turn, { now: this.now });
        return { doc: ledger, serialized };
      },
      options
    );
  }
}

export interface SpendLedgerServiceOptions extends LocalSpendLedgerOptions, S3SpendLedgerOptions {
  s3Bucket?: string;
}

export class SpendLedgerService implements ISpendLedgerService {
  private readonly delegate: ISpendLedgerService;

  constructor(options: SpendLedgerServiceOptions = {}) {
    const s3Bucket = options.s3Bucket || options.bucketName || process.env.S3_STORAGE_BUCKET;
    if (s3Bucket) {
      this.delegate = new S3SpendLedgerService({
        bucketName: s3Bucket,
        s3Client: options.s3Client,
        region: options.region,
        now: options.now,
        defaultLockTimeoutMs: options.defaultLockTimeoutMs,
      });
    } else {
      this.delegate = new LocalSpendLedgerService({
        spendDir: options.spendDir,
        now: options.now,
        defaultLockTimeoutMs: options.defaultLockTimeoutMs,
      });
    }
  }

  getDelegate(): ISpendLedgerService {
    return this.delegate;
  }

  getLedger(userEmail?: string): Promise<UserSpendLedger> {
    return this.delegate.getLedger(userEmail);
  }

  recordTurn(
    userEmail: string | undefined,
    turn: SpendTurnRecord,
    options?: RecordTurnOptions
  ): Promise<UserSpendLedger> {
    return this.delegate.recordTurn(userEmail, turn, options);
  }
}
