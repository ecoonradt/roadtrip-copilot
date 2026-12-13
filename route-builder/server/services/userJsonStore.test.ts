import { describe, it, expect, vi } from 'vitest';
import {
  isNotFoundError,
  isPreconditionFailedError,
  streamToString,
  sanitizeEmailForObjectKey,
  resolveDefaultLocalUserDir,
} from './userJsonStore.js';
import * as path from 'node:path';

describe('userJsonStore helpers', () => {
  describe('streamToString', () => {
    it('handles empty, string, Buffer, Uint8Array, transformToString, text, and async-iterable bodies', async () => {
      expect(await streamToString(undefined)).toBe('');
      expect(await streamToString(null)).toBe('');
      expect(await streamToString('hello')).toBe('hello');
      expect(await streamToString(Buffer.from('buf-utf8-é', 'utf-8'))).toBe('buf-utf8-é');
      expect(await streamToString(new TextEncoder().encode('uint8-é'))).toBe('uint8-é');
      expect(
        await streamToString({ transformToString: async () => 'from-transform' })
      ).toBe('from-transform');
      expect(await streamToString({ text: async () => 'from-text' })).toBe('from-text');

      async function* chunks() {
        yield Buffer.from('chunk-1-');
        yield 'chunk-2';
      }
      expect(await streamToString(chunks())).toBe('chunk-1-chunk-2');
    });

    it('reads Web ReadableStream via getReader() and always calls releaseLock() on success and error', async () => {
      const encoder = new TextEncoder();
      const releaseSuccess = vi.fn();
      const readSuccess = vi
        .fn()
        .mockResolvedValueOnce({ value: encoder.encode('part1-'), done: false })
        .mockResolvedValueOnce({ value: encoder.encode('part2'), done: false })
        .mockResolvedValueOnce({ value: undefined, done: true });

      const okStream = {
        getReader: () => ({
          read: readSuccess,
          releaseLock: releaseSuccess,
        }),
      };

      expect(await streamToString(okStream)).toBe('part1-part2');
      expect(releaseSuccess).toHaveBeenCalledTimes(1);

      const releaseFailure = vi.fn();
      const readFailure = vi
        .fn()
        .mockResolvedValueOnce({ value: encoder.encode('partial'), done: false })
        .mockRejectedValueOnce(new Error('stream aborted'));

      const failingStream = {
        getReader: () => ({
          read: readFailure,
          releaseLock: releaseFailure,
        }),
      };

      await expect(streamToString(failingStream)).rejects.toThrow('stream aborted');
      expect(releaseFailure).toHaveBeenCalledTimes(1);
    });

    it('throws default or custom error on unsupported stream body types', async () => {
      await expect(streamToString({ unsupported: true })).rejects.toThrow(
        'Unsupported S3 response body stream type'
      );

      class CustomStorageError extends Error {}
      await expect(
        streamToString(42, (msg) => new CustomStorageError(msg))
      ).rejects.toBeInstanceOf(CustomStorageError);
    });
  });

  describe('isNotFoundError', () => {
    it('matches AWS S3 and Node ENOENT not-found variants and rejects others', () => {
      expect(isNotFoundError({ name: 'NoSuchKey' })).toBe(true);
      expect(isNotFoundError({ name: 'NotFound' })).toBe(true);
      expect(isNotFoundError({ Code: 'NoSuchKey' })).toBe(true);
      expect(isNotFoundError({ Code: 'NotFound' })).toBe(true);
      expect(isNotFoundError({ code: 'NoSuchKey' })).toBe(true);
      expect(isNotFoundError({ code: 'NotFound' })).toBe(true);
      expect(isNotFoundError({ code: 'ENOENT' })).toBe(true);
      expect(isNotFoundError({ $metadata: { httpStatusCode: 404 } })).toBe(true);

      expect(isNotFoundError(null)).toBe(false);
      expect(isNotFoundError('NoSuchKey')).toBe(false);
      expect(isNotFoundError({ name: 'AccessDenied', $metadata: { httpStatusCode: 403 } })).toBe(
        false
      );
    });
  });

  describe('isPreconditionFailedError', () => {
    it('matches 412 PreconditionFailed and 409 ConditionalRequestConflict variants and rejects others', () => {
      expect(isPreconditionFailedError({ name: 'PreconditionFailed' })).toBe(true);
      expect(isPreconditionFailedError({ Code: 'PreconditionFailed' })).toBe(true);
      expect(isPreconditionFailedError({ code: 'PreconditionFailed' })).toBe(true);
      expect(isPreconditionFailedError({ name: 'ConditionalRequestConflict' })).toBe(true);
      expect(isPreconditionFailedError({ Code: 'ConditionalRequestConflict' })).toBe(true);
      expect(isPreconditionFailedError({ code: 'ConditionalRequestConflict' })).toBe(true);
      expect(isPreconditionFailedError({ $metadata: { httpStatusCode: 412 } })).toBe(true);
      expect(isPreconditionFailedError({ $metadata: { httpStatusCode: 409 } })).toBe(true);
      expect(isPreconditionFailedError({ message: 'At least one precondition failed.' })).toBe(
        true
      );

      expect(isPreconditionFailedError(null)).toBe(false);
      expect(isPreconditionFailedError('PreconditionFailed')).toBe(false);
      expect(
        isPreconditionFailedError({ name: 'AccessDenied', $metadata: { httpStatusCode: 403 } })
      ).toBe(false);
    });
  });

  describe('key & local directory helpers', () => {
    it('sanitizes email keys consistently and resolves local user subdirs under itineraries', () => {
      expect(sanitizeEmailForObjectKey(undefined)).toBe('local-dev@localhost');
      expect(sanitizeEmailForObjectKey('  User+Tag/1@Example.COM ')).toBe(
        'user+tag%2F1@example.com'
      );
      expect(path.basename(resolveDefaultLocalUserDir('.spend'))).toBe('.spend');
      expect(path.basename(path.dirname(resolveDefaultLocalUserDir('.spend')))).toBe('itineraries');
    });
  });
});
