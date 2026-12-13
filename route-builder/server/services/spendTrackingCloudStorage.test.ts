import * as fs from 'node:fs/promises';
import http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import crypto from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  ListObjectsV2Command,
  HeadObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { createApp } from '../app.js';
import { AuthService, SESSION_COOKIE_NAME } from './authService.js';
import { AiService } from './ai/aiService.js';
import { OpenRouterHarnessAdapter } from './ai/openrouter/openrouterService.js';
import { ScoutService } from './scout/scoutService.js';
import { ScoutToolLibrary } from './scout/scoutTools.js';
import {
  ItineraryStorageService,
  KeyedMutex,
} from './itineraryStorageService.js';
import {
  SpendLedgerService,
  LocalSpendLedgerService,
  S3SpendLedgerService,
  type ISpendLedgerService,
} from './spendLedgerService.js';
import {
  MOCK_OPENROUTER_CATALOG,
  makeJsonResponse,
  makeSseResponse,
  sampleTripContext,
  sampleWaypoint,
  withTrackedHttpServer,
} from '../test-helpers/spendTestFixtures.js';

describe('End-to-End Spend Tracking (Cloud S3, Auth Gating, Isolation & Real HTTP)', () => {
  const origEnv = { ...process.env };
  let tempDir: string;

  beforeEach(async () => {
    delete process.env.S3_STORAGE_BUCKET;
    delete process.env.AUTH_ENABLED;
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-spend-cloud-'));
  });

  afterEach(async () => {
    process.env = { ...origEnv };
    await fs.rm(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('tracks S3 ops in cloud mode without self-counting spend.json S3 ops and awaits ledger write before reply ends', async () => {
    process.env.S3_STORAGE_BUCKET = 'cloud-test-bucket';

    let nowMs = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    const store = new Map<string, { body: string; etag: string }>();
    let spendPutCompleted = false;

    const s3Send = vi.fn().mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof ListObjectsV2Command) {
        const prefix = cmd.input.Prefix ?? '';
        const matching = Array.from(store.entries())
          .filter(([k]) => k.startsWith(prefix))
          .map(([k, v]) => ({ Key: k, ETag: v.etag, LastModified: new Date(nowMs) }));
        return { Contents: matching, IsTruncated: false };
      }
      if (cmd instanceof GetObjectCommand) {
        const key = cmd.input.Key ?? '';
        const entry = store.get(key);
        if (!entry) {
          throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
        }
        return {
          Body: { transformToString: async () => entry.body },
          ETag: entry.etag,
          LastModified: new Date(nowMs),
        };
      }
      if (cmd instanceof HeadObjectCommand) {
        const key = cmd.input.Key ?? '';
        const entry = store.get(key);
        if (!entry) {
          throw Object.assign(new Error('NotFound'), { name: 'NotFound' });
        }
        return { ETag: entry.etag, LastModified: new Date(nowMs) };
      }
      if (cmd instanceof PutObjectCommand) {
        const key = cmd.input.Key ?? '';
        const body = String(cmd.input.Body);
        const etag = `"${crypto.createHash('md5').update(body).digest('hex').slice(0, 8)}"`;
        if (key.endsWith('/spend.json')) {
          await new Promise((r) => setTimeout(r, 20));
          store.set(key, { body, etag });
          spendPutCompleted = true;
        } else {
          nowMs += 1000;
          store.set(key, { body, etag });
        }
        return { ETag: etag };
      }
      if (cmd instanceof DeleteObjectCommand) {
        store.delete(cmd.input.Key ?? '');
        return {};
      }
      throw new Error('Unexpected S3 command');
    });

    const s3Client = { send: s3Send } as unknown as S3Client;
    const storageService = new ItineraryStorageService({
      s3Bucket: 'cloud-test-bucket',
      s3Client,
    });
    const spendLedgerService = new SpendLedgerService({
      s3Bucket: 'cloud-test-bucket',
      s3Client,
    });
    expect(spendLedgerService.getDelegate()).toBeInstanceOf(S3SpendLedgerService);

    const authService = new AuthService({
      authEnabled: true,
      jwtSecret: 'cloud-test-jwt-secret-key-at-least-32-bytes!',
      allowedEmails: 'driver@example.com',
    });
    const token = authService.signSessionToken({
      sub: 'user-1',
      email: 'driver@example.com',
      name: 'Driver',
    });

    const app = createApp({
      logger: false,
      authService,
      storageService,
      spendLedgerService,
    });

    const saveRes = await app.inject({
      method: 'POST',
      url: '/api/itineraries/cloud_trip.json',
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: {
        content: {
          trip_name: 'Cloud Trip',
          checkpoints: [{ id: '1', name: 'Start', lat: 34.0, lng: -111.0 }],
        },
      },
    });
    expect(saveRes.statusCode).toBe(200);
    expect(spendPutCompleted).toBe(true);

    await app.inject({
      method: 'GET',
      url: '/api/itineraries',
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    await app.inject({
      method: 'GET',
      url: '/api/itineraries/cloud_trip.json',
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    await app.inject({
      method: 'DELETE',
      url: '/api/itineraries/cloud_trip.json',
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    const ledger = await spendLedgerService.getLedger('driver@example.com');
    expect(ledger.totals.turns).toBe(4);
    expect(ledger.totals.lambdaRequests).toBe(4);
    expect(ledger.totals.cloudFrontRequests).toBe(4);
    expect(ledger.totals.s3PutOrListOps).toBe(2);
    expect(ledger.totals.s3GetOrHeadOps).toBe(3);
    expect(ledger.totals.s3DeleteOps).toBe(1);

    const saveTurn = ledger.recentTurns[3]!;
    expect(saveTurn.infra.lambdaDurationMs).toBe(1000);
    expect(saveTurn.infra.s3PutOrListOps).toBe(1);
    expect(saveTurn.infra.s3GetOrHeadOps).toBe(0);
    expect(saveTurn.infra.cloudFrontEgressBytes).toBe(Buffer.byteLength(saveRes.body, 'utf-8'));
    expect(saveTurn.infra.costNanos).toBeGreaterThanOrEqual(14_534);
    expect(saveTurn.infra.costNanos).toBeLessThan(14_600);
    expect(ledger.recentTurns.map((t) => t.status)).toEqual([
      'success',
      'success',
      'success',
      'success',
    ]);
  });

  it('never writes spend ledger entries on 401/403 auth rejections', async () => {
    const authService = new AuthService({
      authEnabled: true,
      jwtSecret: 'auth-test-jwt-secret-key-at-least-32-bytes!',
      allowedEmails: 'eric@example.com',
    });
    const spendLedgerService = new SpendLedgerService({ spendDir: tempDir });
    const recordTurnSpy = vi.spyOn(spendLedgerService, 'recordTurn');

    const app = createApp({
      logger: false,
      authService,
      spendLedgerService,
    });

    const unauthAi = await app.inject({
      method: 'POST',
      url: '/api/copilot/generate',
      payload: { waypoint: sampleWaypoint },
    });
    expect(unauthAi.statusCode).toBe(401);

    const unauthItin = await app.inject({
      method: 'GET',
      url: '/api/itineraries',
    });
    expect(unauthItin.statusCode).toBe(401);

    const nonAllowlistedToken = authService.signSessionToken({
      sub: 'stranger',
      email: 'stranger@example.com',
      name: 'Stranger',
    });
    const forbiddenRes = await app.inject({
      method: 'POST',
      url: '/api/copilot/day-title',
      cookies: { [SESSION_COOKIE_NAME]: nonAllowlistedToken },
      payload: { dayNumber: 1, stops: [{ name: 'Phoenix' }] },
    });
    expect(forbiddenRes.statusCode).toBe(403);

    expect(recordTurnSpy).not.toHaveBeenCalled();
    expect(await fs.readdir(tempDir)).toEqual([]);
  });

  it('isolates LockTimeoutError and generic ledger errors so responses and upstream 502/503 errors are never masked', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith('/models')) {
        return makeJsonResponse(MOCK_OPENROUTER_CATALOG);
      }
      return makeJsonResponse({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                title: 'Red Rock',
                message: 'Scenic stop ahead.',
                speech: 'Approaching Red Rock Vista ahead.',
                recommended_trigger_radius_miles: 2.0,
              }),
            },
          },
        ],
        usage: { prompt_tokens: 50, completion_tokens: 20, cost: 0.0002 },
      });
    });

    const adapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const localLedger = new LocalSpendLedgerService({ spendDir: tempDir });
    const app = createApp({
      logger: false,
      aiService: new AiService({ adapters: [adapter] }),
      spendLedgerService: localLedger,
    });

    const lockKey = localLedger.getFilePath('local-dev@localhost');
    let releaseLock!: () => void;
    const lockPromise = KeyedMutex.runExclusive(
      lockKey,
      () =>
        new Promise<void>((resolve) => {
          releaseLock = resolve;
        })
    );

    try {
      const okRes = await app.inject({
        method: 'POST',
        url: '/api/copilot/generate',
        payload: { waypoint: sampleWaypoint },
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json().title).toBe('Red Rock');
    } finally {
      releaseLock();
      await lockPromise;
    }

    const failingLedger: ISpendLedgerService = {
      getLedger: vi.fn(),
      recordTurn: vi.fn().mockRejectedValue(new Error('S3 write outage')),
    };
    const badFetchAdapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: vi.fn().mockImplementation(async (url: string) => {
        if (url.endsWith('/models')) return makeJsonResponse(MOCK_OPENROUTER_CATALOG);
        return makeJsonResponse({ choices: [{ finish_reason: 'stop', message: { content: 'bad' } }] });
      }) as unknown as typeof fetch,
    });
    const failApp = createApp({
      logger: false,
      aiService: new AiService({ adapters: [badFetchAdapter] }),
      spendLedgerService: failingLedger,
    });
    const upstreamErrRes = await failApp.inject({
      method: 'POST',
      url: '/api/copilot/generate',
      payload: { waypoint: sampleWaypoint },
    });
    expect(upstreamErrRes.statusCode).toBe(502);
    expect(failingLedger.recordTurn).toHaveBeenCalledTimes(1);

    delete process.env.OPENROUTER_API_KEY;
    const unavailAdapter = new OpenRouterHarnessAdapter({ apiKey: '' });
    const unavailApp = createApp({
      logger: false,
      aiService: new AiService({ adapters: [unavailAdapter] }),
      spendLedgerService: failingLedger,
    });
    const unavailRes = await unavailApp.inject({
      method: 'POST',
      url: '/api/copilot/generate',
      payload: { waypoint: sampleWaypoint },
    });
    expect(unavailRes.statusCode).toBe(503);
    expect(failingLedger.recordTurn).toHaveBeenCalledTimes(2);

    const sseOkAdapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: vi.fn().mockImplementation(async (url: string) => {
        if (url.endsWith('/models')) return makeJsonResponse(MOCK_OPENROUTER_CATALOG);
        return makeSseResponse([
          'data: {"choices":[{"delta":{"content":"Hello roadtripper"}}]}\n\n',
          'data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\n',
          'data: {"choices":[],"usage":{"prompt_tokens":40,"completion_tokens":10,"cost":0.0001}}\n\n',
          'data: [DONE]\n\n',
        ]);
      }) as unknown as typeof fetch,
    });
    const sseAiService = new AiService({ adapters: [sseOkAdapter] });
    const sseScout = new ScoutService({ aiService: sseAiService, toolLibrary: new ScoutToolLibrary() });
    const sseFailApp = createApp({
      logger: false,
      aiService: sseAiService,
      scoutService: sseScout,
      spendLedgerService: failingLedger,
    });
    await withTrackedHttpServer(sseFailApp, async ({ baseUrl }) => {
      const sseRes = await fetch(`${baseUrl}/api/ai/scout/chat/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Connection: 'close' },
        body: JSON.stringify({
          scope: { type: 'day', dayNumber: 1 },
          messages: [{ role: 'user', content: 'Say hello' }],
          tripContext: sampleTripContext,
        }),
      });
      expect(sseRes.status).toBe(200);
      const sseBody = await sseRes.text();
      expect(sseBody).toContain('event: delta');
      expect(sseBody).toContain('event: done');
      expect(sseBody).not.toContain('event: error');
      expect(failingLedger.recordTurn).toHaveBeenCalledTimes(3);
    });
  });

  it('prevents AsyncLocalStorage S3 counter cross-contamination across concurrent requests for different users', async () => {
    process.env.S3_STORAGE_BUCKET = 'concurrent-bucket';

    const store = new Map<string, { body: string; etag: string }>([
      [
        'users/alice@example.com/itineraries/alice.json',
        {
          body: JSON.stringify({ trip_name: 'Alice Trip', checkpoints: [{ id: '1', name: 'A', lat: 34, lng: -111 }] }),
          etag: '"a-1"',
        },
      ],
      [
        'users/bob@example.com/itineraries/bob.json',
        {
          body: JSON.stringify({ trip_name: 'Bob Trip', checkpoints: [{ id: '1', name: 'B', lat: 35, lng: -112 }] }),
          etag: '"b-1"',
        },
      ],
    ]);

    const s3Send = vi.fn().mockImplementation(async (cmd: unknown) => {
      await new Promise((r) => setTimeout(r, 10));
      if (cmd instanceof ListObjectsV2Command) {
        const prefix = cmd.input.Prefix ?? '';
        const contents = Array.from(store.entries())
          .filter(([k]) => k.startsWith(prefix))
          .map(([k, v]) => ({ Key: k, ETag: v.etag, LastModified: new Date() }));
        return { Contents: contents, IsTruncated: false };
      }
      if (cmd instanceof GetObjectCommand) {
        const entry = store.get(cmd.input.Key ?? '');
        if (!entry) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
        return { Body: { transformToString: async () => entry.body }, ETag: entry.etag };
      }
      if (cmd instanceof HeadObjectCommand) {
        const entry = store.get(cmd.input.Key ?? '');
        if (!entry) throw Object.assign(new Error('NotFound'), { name: 'NotFound' });
        return { ETag: entry.etag };
      }
      if (cmd instanceof PutObjectCommand) {
        const key = cmd.input.Key ?? '';
        const body = String(cmd.input.Body);
        const etag = `"${crypto.createHash('md5').update(body).digest('hex').slice(0, 8)}"`;
        store.set(key, { body, etag });
        return { ETag: etag };
      }
      if (cmd instanceof DeleteObjectCommand) {
        store.delete(cmd.input.Key ?? '');
        return {};
      }
      throw new Error('Unexpected S3 command');
    });

    const s3Client = { send: s3Send } as unknown as S3Client;
    const storageService = new ItineraryStorageService({ s3Bucket: 'concurrent-bucket', s3Client });
    const spendLedgerService = new SpendLedgerService({ s3Bucket: 'concurrent-bucket', s3Client });
    const authService = new AuthService({
      authEnabled: true,
      jwtSecret: 'concurrent-jwt-secret-key-at-least-32-bytes!',
      allowedEmails: 'alice@example.com, bob@example.com',
    });

    const aliceToken = authService.signSessionToken({ sub: 'a', email: 'alice@example.com', name: 'Alice' });
    const bobToken = authService.signSessionToken({ sub: 'b', email: 'bob@example.com', name: 'Bob' });

    const app = createApp({ logger: false, authService, storageService, spendLedgerService });

    const [aliceRes, bobRes] = await Promise.all([
      app.inject({
        method: 'GET',
        url: '/api/itineraries',
        cookies: { [SESSION_COOKIE_NAME]: aliceToken },
      }),
      app.inject({
        method: 'DELETE',
        url: '/api/itineraries/bob.json',
        cookies: { [SESSION_COOKIE_NAME]: bobToken },
      }),
    ]);

    expect(aliceRes.statusCode).toBe(200);
    expect(bobRes.statusCode).toBe(200);

    const aliceLedger = await spendLedgerService.getLedger('alice@example.com');
    const bobLedger = await spendLedgerService.getLedger('bob@example.com');

    expect(aliceLedger.totals.s3PutOrListOps).toBe(1);
    expect(aliceLedger.totals.s3GetOrHeadOps).toBe(1);
    expect(aliceLedger.totals.s3DeleteOps).toBe(0);

    expect(bobLedger.totals.s3PutOrListOps).toBe(0);
    expect(bobLedger.totals.s3GetOrHeadOps).toBe(1);
    expect(bobLedger.totals.s3DeleteOps).toBe(1);
  });

  it('records status "success" across real HTTP POST/HEAD requests while ignoring public /api/health and unrouted 404s', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/models')) {
        return makeJsonResponse(MOCK_OPENROUTER_CATALOG);
      }
      const parsedBody = JSON.parse(String(init?.body || '{}')) as {
        stream?: boolean;
        messages?: Array<{ role?: string; content?: string }>;
      };
      if (parsedBody.stream === true) {
        return makeSseResponse([
          'data: {"choices":[{"delta":{"content":"Stop at Bell Rock!"}}]}\n\n',
          'data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\n',
          'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20,"cost":0.00025}}\n\n',
          'data: [DONE]\n\n',
        ]);
      }
      const firstMsg = parsedBody.messages?.[0]?.content || '';
      if (firstMsg.includes('Day 1') || firstMsg.includes('Stops:')) {
        return makeJsonResponse({
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ title: 'High Desert' }) } }],
          usage: { prompt_tokens: 40, completion_tokens: 10, cost: 0.0001 },
        });
      }
      return makeJsonResponse({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                title: 'Red Rock Vista',
                message: 'Scenic overlook ahead.',
                speech: 'Approaching Red Rock Vista.',
                recommended_trigger_radius_miles: 2.0,
              }),
            },
          },
        ],
        usage: { prompt_tokens: 80, completion_tokens: 30, cost: 0.0003 },
      });
    });

    const adapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const aiService = new AiService({ adapters: [adapter] });
    const scoutService = new ScoutService({ aiService, toolLibrary: new ScoutToolLibrary() });
    const itinDir = path.join(tempDir, 'itineraries');
    const storageService = new ItineraryStorageService({
      storageDirectories: [itinDir],
      primaryWriteDirectory: itinDir,
    });
    const spendLedgerService = new SpendLedgerService({ spendDir: path.join(tempDir, 'spend') });

    const app = createApp({
      logger: false,
      aiService,
      scoutService,
      storageService,
      spendLedgerService,
    });
    await withTrackedHttpServer(app, async ({ baseUrl: base }) => {
      const r1 = await fetch(`${base}/api/copilot/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Connection: 'close' },
        body: JSON.stringify({ waypoint: sampleWaypoint }),
      });
      expect(r1.status).toBe(200);

      const r2 = await fetch(`${base}/api/copilot/day-title`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Connection: 'close' },
        body: JSON.stringify({ dayNumber: 1, stops: [{ name: 'Phoenix' }, { name: 'Sedona' }] }),
      });
      expect(r2.status).toBe(200);

      const r3 = await fetch(`${base}/api/ai/scout/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Connection: 'close' },
        body: JSON.stringify({
          scope: { type: 'day', dayNumber: 1 },
          messages: [{ role: 'user', content: 'Suggest a scenic pull-off' }],
          tripContext: sampleTripContext,
        }),
      });
      expect(r3.status).toBe(200);

      const r4 = await fetch(`${base}/api/itineraries/real-http-trip.json`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Connection: 'close' },
        body: JSON.stringify({
          content: {
            trip_name: 'Real HTTP Trip',
            checkpoints: [{ id: '1', name: 'Origin', lat: 34.0, lng: -111.0 }],
          },
        }),
      });
      expect(r4.status).toBe(200);

      const r5 = await fetch(`${base}/api/itineraries`, {
        method: 'HEAD',
        headers: { Connection: 'close' },
      });
      expect(r5.status).toBe(200);

      const rPub = await fetch(`${base}/api/health`, { headers: { Connection: 'close' } });
      expect(rPub.status).toBe(200);
      const r404Post = await fetch(`${base}/api/itineraries`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Connection: 'close' },
        body: JSON.stringify({}),
      });
      expect(r404Post.status).toBe(404);
      const r404Nested = await fetch(`${base}/api/itineraries/a/b`, {
        headers: { Connection: 'close' },
      });
      expect(r404Nested.status).toBe(404);

      const ledger = await spendLedgerService.getLedger('local-dev@localhost');
      expect(ledger.totals.turns).toBe(5);
      expect(ledger.totals.aiCostNanos).toBe(650_000);
      expect(ledger.totals.totalCostUsd).toBe('0.000650000');
      expect(ledger.recentTurns.map((t) => t.operation)).toEqual([
        'itinerary_storage',
        'itinerary_storage',
        'scout_chat',
        'copilot_day_title',
        'copilot_alert',
      ]);
      expect(ledger.recentTurns.map((t) => t.status)).toEqual([
        'success',
        'success',
        'success',
        'success',
        'success',
      ]);
    });
  });

  it('normalizes mixed-case/+ email keys through authGuard and isolates concurrent real HTTP cloud POST requests', async () => {
    process.env.S3_STORAGE_BUCKET = 'concurrent-post-bucket';

    const store = new Map<string, { body: string; etag: string }>();
    const s3Send = vi.fn().mockImplementation(async (cmd: unknown) => {
      await new Promise((r) => setTimeout(r, 15));
      if (cmd instanceof GetObjectCommand) {
        const entry = store.get(cmd.input.Key ?? '');
        if (!entry) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
        return { Body: { transformToString: async () => entry.body }, ETag: entry.etag };
      }
      if (cmd instanceof PutObjectCommand) {
        const key = cmd.input.Key ?? '';
        const body = String(cmd.input.Body);
        const etag = `"${crypto.createHash('md5').update(body).digest('hex').slice(0, 8)}"`;
        store.set(key, { body, etag });
        return { ETag: etag };
      }
      if (cmd instanceof ListObjectsV2Command) {
        return { Contents: [], IsTruncated: false };
      }
      if (cmd instanceof HeadObjectCommand) {
        throw Object.assign(new Error('NotFound'), { name: 'NotFound' });
      }
      if (cmd instanceof DeleteObjectCommand) {
        return {};
      }
      throw new Error(`Unexpected S3 command`);
    });

    const s3Client = { send: s3Send } as unknown as S3Client;
    const storageService = new ItineraryStorageService({ s3Bucket: 'concurrent-post-bucket', s3Client });
    const spendLedgerService = new SpendLedgerService({ s3Bucket: 'concurrent-post-bucket', s3Client });
    const authService = new AuthService({
      authEnabled: true,
      jwtSecret: 'concurrent-post-jwt-secret-at-least-32b!',
      allowedEmails: 'Alice+Roadtrip@Example.COM, Bob@Example.COM',
    });

    const aliceToken = authService.signSessionToken({
      sub: 'alice-plus',
      email: 'Alice+Roadtrip@Example.COM',
      name: 'Alice',
    });
    const bobToken = authService.signSessionToken({
      sub: 'bob',
      email: 'Bob@Example.COM',
      name: 'Bob',
    });

    const app = createApp({ logger: false, authService, storageService, spendLedgerService });
    await withTrackedHttpServer(app, async ({ baseUrl: base }) => {
      const [aliceRes, bobRes] = await Promise.all([
        fetch(`${base}/api/itineraries/alice-route.json`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: `${SESSION_COOKIE_NAME}=${aliceToken}`,
            Connection: 'close',
          },
          body: JSON.stringify({
            content: {
              trip_name: 'Alice Route',
              checkpoints: [{ id: '1', name: 'Start', lat: 34, lng: -111 }],
            },
          }),
        }),
        fetch(`${base}/api/itineraries/bob-route.json`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${bobToken}`,
            Connection: 'close',
          },
          body: JSON.stringify({
            content: {
              trip_name: 'Bob Route',
              checkpoints: [{ id: '1', name: 'Start', lat: 35, lng: -112 }],
            },
          }),
        }),
      ]);

      expect(aliceRes.status).toBe(200);
      expect(bobRes.status).toBe(200);

      expect(store.has('users/alice+roadtrip@example.com/spend.json')).toBe(true);
      expect(store.has('users/bob@example.com/spend.json')).toBe(true);

      const aliceLedger = await spendLedgerService.getLedger('Alice+Roadtrip@Example.COM');
      const bobLedger = await spendLedgerService.getLedger('bob@example.com');

      expect(aliceLedger.userEmail).toBe('alice+roadtrip@example.com');
      expect(aliceLedger.totals.turns).toBe(1);
      expect(aliceLedger.totals.lambdaRequests).toBe(1);
      expect(aliceLedger.totals.cloudFrontRequests).toBe(1);
      expect(aliceLedger.totals.s3PutOrListOps).toBe(1);
      expect(aliceLedger.totals.s3GetOrHeadOps).toBe(0);
      expect(aliceLedger.totals.s3DeleteOps).toBe(0);
      expect(aliceLedger.recentTurns[0]?.status).toBe('success');

      expect(bobLedger.userEmail).toBe('bob@example.com');
      expect(bobLedger.totals.turns).toBe(1);
      expect(bobLedger.totals.s3PutOrListOps).toBe(1);
      expect(bobLedger.recentTurns[0]?.status).toBe('success');
    });
  });

  it('records 4xx turns (400 validation and 412 conditional POST/DELETE) once with exact S3 ops and contract status "success"', async () => {
    process.env.S3_STORAGE_BUCKET = 'conflict-4xx-bucket';

    const store = new Map<string, { body: string; etag: string }>([
      [
        'users/local-dev@localhost/itineraries/trip.json',
        {
          body: JSON.stringify({ trip_name: 'Existing Trip', checkpoints: [] }),
          etag: '"etag-current"',
        },
      ],
    ]);

    const s3Send = vi.fn().mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof GetObjectCommand) {
        const entry = store.get(cmd.input.Key ?? '');
        if (!entry) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
        return { Body: { transformToString: async () => entry.body }, ETag: entry.etag };
      }
      if (cmd instanceof HeadObjectCommand) {
        const entry = store.get(cmd.input.Key ?? '');
        if (!entry) throw Object.assign(new Error('NotFound'), { name: 'NotFound' });
        return { ETag: entry.etag };
      }
      if (cmd instanceof PutObjectCommand) {
        const key = cmd.input.Key ?? '';
        const existing = store.get(key);
        if (cmd.input.IfMatch && existing && existing.etag !== cmd.input.IfMatch) {
          throw Object.assign(new Error('PreconditionFailed'), {
            name: 'PreconditionFailed',
            $metadata: { httpStatusCode: 412 },
          });
        }
        const body = String(cmd.input.Body);
        const etag = `"${crypto.createHash('md5').update(body).digest('hex').slice(0, 8)}"`;
        store.set(key, { body, etag });
        return { ETag: etag };
      }
      throw new Error('Unexpected S3 command');
    });

    const s3Client = { send: s3Send } as unknown as S3Client;
    const storageService = new ItineraryStorageService({
      s3Bucket: 'conflict-4xx-bucket',
      s3Client,
    });
    const spendLedgerService = new SpendLedgerService({
      s3Bucket: 'conflict-4xx-bucket',
      s3Client,
    });
    const app = createApp({ logger: false, storageService, spendLedgerService });

    const badAiRes = await app.inject({
      method: 'POST',
      url: '/api/copilot/generate',
      payload: {},
    });
    expect(badAiRes.statusCode).toBe(400);

    let ledger = await spendLedgerService.getLedger('local-dev@localhost');
    expect(ledger.totals.turns).toBe(1);
    expect(ledger.recentTurns[0]).toMatchObject({
      operation: 'copilot_alert',
      status: 'success',
      aiCalls: 0,
      infra: {
        lambdaRequests: 1,
        cloudFrontRequests: 1,
        s3GetOrHeadOps: 0,
        s3PutOrListOps: 0,
        s3DeleteOps: 0,
      },
    });

    const stalePostRes = await app.inject({
      method: 'POST',
      url: '/api/itineraries/trip.json',
      headers: { 'if-match': '"etag-stale"' },
      payload: { content: { trip_name: 'Updated', checkpoints: [] } },
    });
    expect(stalePostRes.statusCode).toBe(412);

    ledger = await spendLedgerService.getLedger('local-dev@localhost');
    expect(ledger.totals.turns).toBe(2);
    expect(ledger.recentTurns[0]).toMatchObject({
      operation: 'itinerary_storage',
      status: 'success',
      infra: {
        lambdaRequests: 1,
        cloudFrontRequests: 1,
        s3GetOrHeadOps: 0,
        s3PutOrListOps: 1,
        s3DeleteOps: 0,
      },
    });

    const staleDeleteRes = await app.inject({
      method: 'DELETE',
      url: '/api/itineraries/trip.json',
      headers: { 'if-match': '"etag-stale"' },
    });
    expect(staleDeleteRes.statusCode).toBe(412);

    ledger = await spendLedgerService.getLedger('local-dev@localhost');
    expect(ledger.totals.turns).toBe(3);
    expect(ledger.recentTurns[0]).toMatchObject({
      operation: 'itinerary_storage',
      status: 'success',
      infra: {
        lambdaRequests: 1,
        cloudFrontRequests: 1,
        s3GetOrHeadOps: 1,
        s3PutOrListOps: 0,
        s3DeleteOps: 0,
      },
    });
  });

  it('records aborted non-Scout POST /api/copilot/generate over real HTTP with status "aborted"', async () => {
    let enteredGenerate!: () => void;
    const generateEntered = new Promise<void>((resolve) => {
      enteredGenerate = resolve;
    });
    let releaseGenerate!: () => void;
    const generateReleased = new Promise<void>((resolve) => {
      releaseGenerate = resolve;
    });

    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith('/models')) {
        return makeJsonResponse(MOCK_OPENROUTER_CATALOG);
      }
      enteredGenerate();
      await generateReleased;
      return makeJsonResponse({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                title: 'Red Rock Vista',
                message: 'Target arrival 10:30 AM.',
                speech: 'Approaching Red Rock Vista ahead.',
                recommended_trigger_radius_miles: 2.0,
              }),
            },
          },
        ],
        usage: { prompt_tokens: 60, completion_tokens: 15, cost: 0.0002 },
      });
    });

    const adapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const spendLedgerService = new SpendLedgerService({ spendDir: tempDir });
    const recordTurnSpy = vi.spyOn(spendLedgerService, 'recordTurn');
    const app = createApp({
      logger: false,
      aiService: new AiService({ adapters: [adapter] }),
      spendLedgerService,
    });

    await withTrackedHttpServer(app, async ({ port }) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/api/copilot/generate',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      req.on('error', () => undefined);
      req.end(JSON.stringify({ waypoint: sampleWaypoint }));

      await generateEntered;
      req.destroy();
      await new Promise((r) => setTimeout(r, 30));
      releaseGenerate();

      await vi.waitFor(
        () => {
          expect(recordTurnSpy).toHaveBeenCalledTimes(1);
        },
        { timeout: 3_000 }
      );
      await new Promise((r) => setTimeout(r, 50));
      expect(recordTurnSpy).toHaveBeenCalledTimes(1);

      const ledger = await spendLedgerService.getLedger('local-dev@localhost');
      expect(ledger.totals.turns).toBe(1);
      expect(ledger.recentTurns).toHaveLength(1);
      expect(ledger.recentTurns[0]).toMatchObject({
        operation: 'copilot_alert',
        status: 'aborted',
        aiCalls: 1,
        aiCostNanos: 200_000,
        totalCostUsd: '0.000200000',
      });
    });
  });
});
