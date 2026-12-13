import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import crypto from 'node:crypto';
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  type PutObjectCommandInput,
} from '@aws-sdk/client-s3';

export const MAX_S3_CAS_RETRIES = 4;

export class PreconditionFailedError extends Error {
  readonly statusCode: number = 412;

  constructor(message = 'Precondition Failed') {
    super(message);
    this.name = 'PreconditionFailedError';
  }
}

export interface KeyedMutexOptions {
  timeoutMs?: number;
}

export class LockTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LockTimeoutError';
    Object.setPrototypeOf(this, LockTimeoutError.prototype);
  }
}

interface MutexWaiter {
  grant: () => void;
}

interface MutexState {
  locked: boolean;
  waiters: MutexWaiter[];
}

/**
 * In-process FIFO keyed mutex for coordinating concurrent writes to the same local file.
 *
 * NOTE: Single-process by design. Running multiple server processes against the same
 * local itineraries directory is unsupported. In production, Amazon S3 provides
 * cross-process atomicity via HTTP conditional writes (If-Match / If-None-Match).
 */
export class KeyedMutex {
  static readonly DEFAULT_TIMEOUT_MS = 5000;
  private static states = new Map<string, MutexState>();

  static async runExclusive<T>(
    key: string,
    fn: () => Promise<T>,
    options?: KeyedMutexOptions
  ): Promise<T> {
    const canonicalKey = path.resolve(key);
    const timeoutMs = options?.timeoutMs ?? KeyedMutex.DEFAULT_TIMEOUT_MS;

    let state = KeyedMutex.states.get(canonicalKey);
    if (!state) {
      state = { locked: false, waiters: [] };
      KeyedMutex.states.set(canonicalKey, state);
    }

    if (state.locked) {
      await new Promise<void>((resolve, reject) => {
        let granted = false;
        let timer: NodeJS.Timeout | null = null;

        const waiter: MutexWaiter = {
          grant: () => {
            granted = true;
            if (timer) {
              clearTimeout(timer);
              timer = null;
            }
            resolve();
          },
        };

        timer = setTimeout(() => {
          if (granted) return;
          const current = KeyedMutex.states.get(canonicalKey);
          if (current) {
            const idx = current.waiters.indexOf(waiter);
            if (idx !== -1) {
              current.waiters.splice(idx, 1);
            }
            if (!current.locked && current.waiters.length === 0) {
              KeyedMutex.states.delete(canonicalKey);
            }
          }
          reject(new LockTimeoutError(`Timeout acquiring lock for ${key} after ${timeoutMs}ms`));
        }, timeoutMs);

        state!.waiters.push(waiter);
      });
    } else {
      state.locked = true;
    }

    try {
      return await fn();
    } finally {
      const current = KeyedMutex.states.get(canonicalKey);
      if (current) {
        if (current.waiters.length > 0) {
          const nextWaiter = current.waiters.shift()!;
          nextWaiter.grant();
        } else {
          current.locked = false;
          KeyedMutex.states.delete(canonicalKey);
        }
      }
    }
  }

  async runExclusive<T>(
    key: string,
    fn: () => Promise<T>,
    options?: KeyedMutexOptions
  ): Promise<T> {
    return KeyedMutex.runExclusive(key, fn, options);
  }
}

export function sanitizeEmailForObjectKey(userEmail?: string): string {
  const rawEmail = (userEmail || '').trim().toLowerCase() || 'local-dev@localhost';
  return rawEmail.replace(/[^a-z0-9.@+_-]/g, (c) => {
    return `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`;
  });
}

export function resolveDefaultLocalUserDir(subDir: string): string {
  const cwd = process.cwd();
  const base = path.basename(cwd);
  const root = base === 'route-builder' ? path.resolve(cwd, '..') : cwd;
  return path.resolve(root, 'itineraries', subDir);
}

export function isNotFoundError(err: unknown): boolean {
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
    e.Code === 'NotFound' ||
    e.code === 'NoSuchKey' ||
    e.code === 'NotFound' ||
    e.code === 'ENOENT' ||
    e.$metadata?.httpStatusCode === 404
  );
}

export function isPreconditionFailedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    name?: string;
    Code?: string;
    code?: string;
    $metadata?: { httpStatusCode?: number };
    message?: string;
  };
  return (
    e.name === 'PreconditionFailed' ||
    e.Code === 'PreconditionFailed' ||
    e.code === 'PreconditionFailed' ||
    e.name === 'ConditionalRequestConflict' ||
    e.Code === 'ConditionalRequestConflict' ||
    e.code === 'ConditionalRequestConflict' ||
    e.$metadata?.httpStatusCode === 412 ||
    e.$metadata?.httpStatusCode === 409 ||
    (typeof e.message === 'string' && e.message.toLowerCase().includes('precondition failed'))
  );
}

export async function streamToString(
  body: unknown,
  createError: (message: string) => Error = (msg) => new Error(msg)
): Promise<string> {
  if (!body) return '';
  if (typeof body === 'string') return body;
  if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
    return Buffer.from(body).toString('utf-8');
  }
  const b = body as {
    transformToString?: () => Promise<string>;
    text?: () => Promise<string>;
    getReader?: () => ReadableStreamDefaultReader<Uint8Array>;
    [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array | string>;
  };
  if (typeof b.transformToString === 'function') {
    return b.transformToString();
  }
  if (typeof b.text === 'function') {
    return b.text();
  }
  if (typeof b[Symbol.asyncIterator] === 'function') {
    const chunks: Buffer[] = [];
    for await (const chunk of body as AsyncIterable<Uint8Array | string>) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString('utf-8');
  }
  if (typeof b.getReader === 'function') {
    const reader = b.getReader();
    const decoder = new TextDecoder('utf-8');
    let out = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) out += decoder.decode(value, { stream: true });
      }
      out += decoder.decode();
      return out;
    } finally {
      reader.releaseLock();
    }
  }
  throw createError('Unsupported S3 response body stream type');
}

export interface UserJsonUpdateOptions {
  lockTimeoutMs?: number;
}

export interface UserJsonApplyResult<TDoc> {
  doc: TDoc;
  serialized?: string;
}

export interface UserJsonDocumentSpec<TDoc> {
  /** Document name without extension, e.g. 'settings' -> users/{safeEmail}/settings.json & itineraries/.settings/{safeEmail}.json */
  documentName: string;
  /** Human-readable label for conflict error messages, e.g. 'settings' or 'spend ledger' */
  resourceLabel: string;
  parse(rawText: string, userEmail?: string): TDoc;
  createDefault(userEmail?: string): TDoc;
  /** Factory for storage-integrity errors (missing ETag, unsupported stream type). Defaults to Error. */
  createStorageError?: (message: string) => Error;
}

export interface IUserJsonStore<TDoc> {
  get(userEmail?: string): Promise<TDoc>;
  update(
    userEmail: string | undefined,
    apply: (current: TDoc) => UserJsonApplyResult<TDoc>,
    options?: UserJsonUpdateOptions
  ): Promise<TDoc>;
}

export interface LocalUserJsonStoreOptions<TDoc> {
  spec: UserJsonDocumentSpec<TDoc>;
  dir?: string;
  defaultLockTimeoutMs?: number;
}

export class LocalUserJsonStore<TDoc> implements IUserJsonStore<TDoc> {
  private readonly spec: UserJsonDocumentSpec<TDoc>;
  private readonly dir: string;
  private readonly defaultLockTimeoutMs?: number;

  constructor(options: LocalUserJsonStoreOptions<TDoc>) {
    this.spec = options.spec;
    this.dir = options.dir || resolveDefaultLocalUserDir(`.${this.spec.documentName}`);
    this.defaultLockTimeoutMs = options.defaultLockTimeoutMs;
  }

  public getFilePath(userEmail?: string): string {
    const safeEmail = sanitizeEmailForObjectKey(userEmail);
    return path.join(this.dir, `${safeEmail}.json`);
  }

  private async readDocFile(filePath: string, userEmail?: string): Promise<TDoc> {
    try {
      const raw = await fs.readFile(filePath, 'utf-8');
      return this.spec.parse(raw, userEmail);
    } catch (err: unknown) {
      if (isNotFoundError(err)) {
        return this.spec.createDefault(userEmail);
      }
      throw err;
    }
  }

  async get(userEmail?: string): Promise<TDoc> {
    const filePath = this.getFilePath(userEmail);
    const lockOptions =
      this.defaultLockTimeoutMs !== undefined
        ? { timeoutMs: this.defaultLockTimeoutMs }
        : undefined;
    return KeyedMutex.runExclusive(
      filePath,
      async () => this.readDocFile(filePath, userEmail),
      lockOptions
    );
  }

  async update(
    userEmail: string | undefined,
    apply: (current: TDoc) => UserJsonApplyResult<TDoc>,
    options?: UserJsonUpdateOptions
  ): Promise<TDoc> {
    const filePath = this.getFilePath(userEmail);
    const timeoutMs = options?.lockTimeoutMs ?? this.defaultLockTimeoutMs;
    const lockOptions = timeoutMs !== undefined ? { timeoutMs } : undefined;

    return KeyedMutex.runExclusive(
      filePath,
      async () => {
        await fs.mkdir(this.dir, { recursive: true });
        const current = await this.readDocFile(filePath, userEmail);
        const { doc, serialized } = apply(current);
        const payload = serialized ?? JSON.stringify(doc, null, 2);
        const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
        try {
          await fs.writeFile(tmpPath, payload, 'utf-8');
          await fs.rename(tmpPath, filePath);
        } catch (err: unknown) {
          await fs.unlink(tmpPath).catch(() => {});
          throw err;
        }
        return doc;
      },
      lockOptions
    );
  }
}

export interface S3UserJsonStoreOptions<TDoc> {
  spec: UserJsonDocumentSpec<TDoc>;
  bucketName?: string;
  s3Client?: S3Client;
  region?: string;
  defaultLockTimeoutMs?: number;
  serviceName?: string;
}

export class S3UserJsonStore<TDoc> implements IUserJsonStore<TDoc> {
  private readonly spec: UserJsonDocumentSpec<TDoc>;
  private readonly bucketName: string;
  public readonly client: S3Client;
  private readonly defaultLockTimeoutMs?: number;

  constructor(options: S3UserJsonStoreOptions<TDoc>) {
    this.spec = options.spec;
    this.bucketName = options.bucketName || process.env.S3_STORAGE_BUCKET || '';
    if (!this.bucketName) {
      const label = options.serviceName || 'S3UserJsonStore';
      throw new Error(
        `${label} requires bucketName option or S3_STORAGE_BUCKET environment variable`
      );
    }
    const region = options.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
    this.client = options.s3Client || new S3Client(region ? { region } : {});
    this.defaultLockTimeoutMs = options.defaultLockTimeoutMs;
  }

  public getObjectKey(userEmail?: string): string {
    const safeEmail = sanitizeEmailForObjectKey(userEmail);
    return `users/${safeEmail}/${this.spec.documentName}.json`;
  }

  private async readWithEtag(
    key: string,
    userEmail?: string
  ): Promise<{ doc: TDoc; etag?: string }> {
    const createError = this.spec.createStorageError ?? ((msg: string) => new Error(msg));
    try {
      const res = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucketName,
          Key: key,
        })
      );
      const etag = typeof res.ETag === 'string' && res.ETag.trim() ? res.ETag.trim() : undefined;
      if (!etag) {
        throw createError(`S3 GetObject response for "${key}" is missing required ETag`);
      }
      const text = await streamToString(res.Body, createError);
      return {
        doc: this.spec.parse(text, userEmail),
        etag,
      };
    } catch (err: unknown) {
      if (isNotFoundError(err)) {
        return { doc: this.spec.createDefault(userEmail), etag: undefined };
      }
      throw err;
    }
  }

  async get(userEmail?: string): Promise<TDoc> {
    const key = this.getObjectKey(userEmail);
    const { doc } = await this.readWithEtag(key, userEmail);
    return doc;
  }

  async update(
    userEmail: string | undefined,
    apply: (current: TDoc) => UserJsonApplyResult<TDoc>,
    options?: UserJsonUpdateOptions
  ): Promise<TDoc> {
    const key = this.getObjectKey(userEmail);
    const timeoutMs = options?.lockTimeoutMs ?? this.defaultLockTimeoutMs;
    const lockOptions = timeoutMs !== undefined ? { timeoutMs } : undefined;

    return KeyedMutex.runExclusive(
      `${this.bucketName}/${key}`,
      async () => {
        for (let attempt = 0; attempt < MAX_S3_CAS_RETRIES; attempt++) {
          const { doc: current, etag } = await this.readWithEtag(key, userEmail);
          const { doc: next, serialized } = apply(current);
          const payload = serialized ?? JSON.stringify(next, null, 2);

          const input: PutObjectCommandInput = {
            Bucket: this.bucketName,
            Key: key,
            Body: payload,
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
                `Concurrent ${this.spec.resourceLabel} update conflict for "${key}" after ${MAX_S3_CAS_RETRIES} attempts`
              );
            }
            throw err;
          }
        }

        throw new PreconditionFailedError(
          `Failed to persist ${this.spec.resourceLabel} for "${key}"`
        );
      },
      lockOptions
    );
  }
}
