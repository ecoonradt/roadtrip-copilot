import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createApp } from '../app.js';
import { AiService } from '../services/ai/aiService.js';
import { OpenRouterHarnessAdapter } from '../services/ai/openrouter/openrouterService.js';
import { AuthService, SESSION_COOKIE_NAME } from '../services/authService.js';
import { createEmptyUserSpendLedger } from '../services/spendLedger.js';
import {
  LocalSpendLedgerService,
  S3SpendLedgerService,
  SpendLedgerService,
  type ISpendLedgerService,
} from '../services/spendLedgerService.js';
import { sanitizeEmailForObjectKey } from '../services/userJsonStore.js';
import {
  MOCK_OPENROUTER_CATALOG,
  makeJsonResponse,
  sampleWaypoint,
} from '../test-helpers/spendTestFixtures.js';

const FRONTEND_SRC_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../src'
);

async function collectNonTestSourceFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectNonTestSourceFiles(fullPath)));
    } else if (
      entry.isFile() &&
      /\.(ts|tsx|js|jsx)$/.test(entry.name) &&
      !/\.test\.(ts|tsx|js|jsx)$/.test(entry.name)
    ) {
      files.push(fullPath);
    }
  }
  return files;
}

describe('GET /api/spend route', () => {
  const jwtSecret = 'test-jwt-secret-for-spend-routes-verification!!';
  const origEnv = { ...process.env };
  let tempDir: string;

  beforeEach(async () => {
    delete process.env.S3_STORAGE_BUCKET;
    delete process.env.AUTH_ENABLED;
    delete process.env.OPENROUTER_API_KEY;
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-spend-route-test-'));
  });

  afterEach(async () => {
    process.env = { ...origEnv };
    await fs.rm(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('requires authentication and allowlist membership (401 / 403) and writes zero ledger files', async () => {
    const authService = new AuthService({
      authEnabled: true,
      jwtSecret,
      allowedEmails: 'eric@example.com',
    });
    const spendLedgerService = new SpendLedgerService({ spendDir: tempDir });
    const app = createApp({ authService, spendLedgerService });

    const unauthRes = await app.inject({ method: 'GET', url: '/api/spend' });
    expect(unauthRes.statusCode).toBe(401);

    const strangerToken = authService.signSessionToken({
      sub: 'stranger-1',
      email: 'stranger@example.com',
      name: 'Stranger',
    });

    const forbiddenCookieRes = await app.inject({
      method: 'GET',
      url: '/api/spend',
      cookies: { [SESSION_COOKIE_NAME]: strangerToken },
    });
    expect(forbiddenCookieRes.statusCode).toBe(403);

    const forbiddenBearerRes = await app.inject({
      method: 'GET',
      url: '/api/spend',
      headers: { Authorization: `Bearer ${strangerToken}` },
    });
    expect(forbiddenBearerRes.statusCode).toBe(403);

    expect(await fs.readdir(tempDir)).toEqual([]);
  });

  it('returns an initialized empty schema v1 ledger on first GET /api/spend without creating files or turns', async () => {
    const authService = new AuthService({
      authEnabled: true,
      jwtSecret,
      allowedEmails: 'Alice+Roadtrip@Example.COM',
    });
    const spendLedgerService = new SpendLedgerService({ spendDir: tempDir });
    const app = createApp({ authService, spendLedgerService });

    const token = authService.signSessionToken({
      sub: 'alice-1',
      email: 'Alice+Roadtrip@Example.COM',
      name: 'Alice',
    });

    const expectedEmpty = {
      schemaVersion: 1,
      userEmail: 'alice+roadtrip@example.com',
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
    };

    const cookieRes = await app.inject({
      method: 'GET',
      url: '/api/spend',
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    expect(cookieRes.statusCode).toBe(200);
    expect(cookieRes.json()).toEqual(expectedEmpty);

    const bearerRes = await app.inject({
      method: 'GET',
      url: '/api/spend',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(bearerRes.statusCode).toBe(200);
    expect(bearerRes.json()).toEqual(expectedEmpty);

    // Inspecting /api/spend must never create a ledger file or record a turn
    expect(await fs.readdir(tempDir)).toEqual([]);
  });

  it('reflects tracked AI turn rollups accurately, remains read-only on repeat GETs, and isolates users', async () => {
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
                title: 'Mather Point',
                message: 'South Rim overlook coming up at 9:15 AM.',
                speech: 'Approaching Mather Point overlook ahead.',
                recommended_trigger_radius_miles: 2.0,
              }),
            },
          },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 45, cost: 0.00042 },
      });
    });

    const adapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const aiService = new AiService({ adapters: [adapter] });
    const authService = new AuthService({
      authEnabled: true,
      jwtSecret,
      allowedEmails: 'eric@example.com, bob@example.com',
    });
    const spendLedgerService = new SpendLedgerService({ spendDir: tempDir });
    const app = createApp({ authService, aiService, spendLedgerService });

    const ericToken = authService.signSessionToken({
      sub: 'eric',
      email: 'eric@example.com',
      name: 'Eric',
    });
    const bobToken = authService.signSessionToken({
      sub: 'bob',
      email: 'bob@example.com',
      name: 'Bob',
    });

    const genRes = await app.inject({
      method: 'POST',
      url: '/api/copilot/generate',
      cookies: { [SESSION_COOKIE_NAME]: ericToken },
      payload: { waypoint: sampleWaypoint },
    });
    expect(genRes.statusCode).toBe(200);

    const firstSpendRes = await app.inject({
      method: 'GET',
      url: '/api/spend',
      cookies: { [SESSION_COOKIE_NAME]: ericToken },
    });
    expect(firstSpendRes.statusCode).toBe(200);
    const ledger = firstSpendRes.json();

    expect(ledger.userEmail).toBe('eric@example.com');
    expect(ledger.totals).toMatchObject({
      turns: 1,
      aiCalls: 1,
      unmeteredAiCalls: 0,
      stalePricedAiCalls: 0,
      inputTokens: 120,
      outputTokens: 45,
      googlePlacesCalls: 0,
      braveSearchCalls: 0,
      lambdaRequests: 0,
      cloudFrontRequests: 0,
      cloudFrontEgressBytes: 0,
      aiCostNanos: 420_000,
      toolCostNanos: 0,
      infraCostNanos: 0,
      totalCostNanos: 420_000,
      aiCostUsd: '0.000420000',
      toolCostUsd: '0.000000000',
      infraCostUsd: '0.000000000',
      totalCostUsd: '0.000420000',
    });
    expect(ledger.byOperation.copilot_alert).toMatchObject({
      turns: 1,
      aiCalls: 1,
      totalCostNanos: 420_000,
      totalCostUsd: '0.000420000',
    });
    expect(ledger.recentTurns).toHaveLength(1);
    expect(ledger.recentTurns[0]).toMatchObject({
      operation: 'copilot_alert',
      status: 'success',
      providerId: 'openrouter',
      modelId: '~anthropic/claude-haiku-latest',
      totalCostUsd: '0.000420000',
    });

    // Repeated GET /api/spend does not increment turns or alter spend
    const secondSpendRes = await app.inject({
      method: 'GET',
      url: '/api/spend',
      headers: { Authorization: `Bearer ${ericToken}` },
    });
    expect(secondSpendRes.statusCode).toBe(200);
    expect(secondSpendRes.json().totals.turns).toBe(1);
    expect(secondSpendRes.json().totals.totalCostUsd).toBe('0.000420000');

    // Second allowlisted user remains completely isolated
    const bobSpendRes = await app.inject({
      method: 'GET',
      url: '/api/spend',
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    expect(bobSpendRes.statusCode).toBe(200);
    expect(bobSpendRes.json().userEmail).toBe('bob@example.com');
    expect(bobSpendRes.json().totals.turns).toBe(0);
    expect(bobSpendRes.json().totals.totalCostUsd).toBe('0.000000000');
  });

  it('works in local dev mode (authEnabled: false) using local-dev@localhost', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith('/models')) {
        return makeJsonResponse(MOCK_OPENROUTER_CATALOG);
      }
      return makeJsonResponse({
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ title: 'Canyon Rim' }) } }],
        usage: { prompt_tokens: 60, completion_tokens: 15, cost: 0.00015 },
      });
    });

    const adapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const authService = new AuthService({ authEnabled: false });
    const spendLedgerService = new SpendLedgerService({ spendDir: tempDir });
    const app = createApp({
      authService,
      aiService: new AiService({ adapters: [adapter] }),
      spendLedgerService,
    });

    const initialRes = await app.inject({ method: 'GET', url: '/api/spend' });
    expect(initialRes.statusCode).toBe(200);
    expect(initialRes.json().userEmail).toBe('local-dev@localhost');
    expect(initialRes.json().totals.turns).toBe(0);

    const titleRes = await app.inject({
      method: 'POST',
      url: '/api/copilot/day-title',
      payload: { dayNumber: 1, stops: [{ name: 'Flagstaff' }, { name: 'Grand Canyon' }] },
    });
    expect(titleRes.statusCode).toBe(200);

    const afterRes = await app.inject({ method: 'GET', url: '/api/spend' });
    expect(afterRes.statusCode).toBe(200);
    expect(afterRes.json().userEmail).toBe('local-dev@localhost');
    expect(afterRes.json().totals).toMatchObject({
      turns: 1,
      aiCalls: 1,
      aiCostNanos: 150_000,
      totalCostNanos: 150_000,
      totalCostUsd: '0.000150000',
    });
  });

  it('fails loudly with HTTP 500 when spend storage fails, contains corrupt JSON, or mismatches userEmail', async () => {
    const authService = new AuthService({ authEnabled: false });

    const failingService: ISpendLedgerService = {
      getLedger: async () => {
        throw new Error('Simulated S3 read failure');
      },
      recordTurn: vi.fn(),
    };
    const mockErrApp = createApp({ authService, spendLedgerService: failingService });
    const mockErrRes = await mockErrApp.inject({ method: 'GET', url: '/api/spend' });
    expect(mockErrRes.statusCode).toBe(500);
    expect(mockErrRes.json().message ?? mockErrRes.json().error).toContain('Simulated S3 read failure');

    // Real LocalSpendLedgerService reading corrupt JSON file must fail loudly (no silent reset)
    const corruptPath = path.join(tempDir, `${sanitizeEmailForObjectKey('local-dev@localhost')}.json`);
    await fs.writeFile(corruptPath, '{corrupt-ledger-json', 'utf-8');

    const realLedger = new LocalSpendLedgerService({ spendDir: tempDir });
    const realErrApp = createApp({ authService, spendLedgerService: realLedger });
    const corruptRes = await realErrApp.inject({ method: 'GET', url: '/api/spend' });
    expect(corruptRes.statusCode).toBe(500);

    // Real LocalSpendLedgerService reading valid JSON with mismatched userEmail must fail loudly (500)
    const wrongOwnerLedger = createEmptyUserSpendLedger('other-driver@example.com');
    await fs.writeFile(corruptPath, JSON.stringify(wrongOwnerLedger), 'utf-8');
    const localMismatchRes = await realErrApp.inject({ method: 'GET', url: '/api/spend' });
    expect(localMismatchRes.statusCode).toBe(500);

    // Real S3SpendLedgerService failing with AccessDenied, corrupt JSON, or mismatched userEmail must fail loudly (500)
    const s3DeniedClient = {
      send: vi.fn().mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof GetObjectCommand) {
          throw Object.assign(new Error('Access Denied'), {
            name: 'AccessDenied',
            $metadata: { httpStatusCode: 403 },
          });
        }
        throw new Error('Unexpected S3 command');
      }),
    } as unknown as S3Client;
    const s3DeniedApp = createApp({
      authService,
      spendLedgerService: new S3SpendLedgerService({
        bucketName: 'spend-err-bkt',
        s3Client: s3DeniedClient,
      }),
    });
    const s3DeniedRes = await s3DeniedApp.inject({ method: 'GET', url: '/api/spend' });
    expect(s3DeniedRes.statusCode).toBe(500);

    const s3CorruptClient = {
      send: vi.fn().mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof GetObjectCommand) {
          return {
            Body: { transformToString: async () => '{corrupt-s3-ledger-json' },
            ETag: '"bad-1"',
          };
        }
        throw new Error('Unexpected S3 command');
      }),
    } as unknown as S3Client;
    const s3CorruptApp = createApp({
      authService,
      spendLedgerService: new S3SpendLedgerService({
        bucketName: 'spend-corrupt-bkt',
        s3Client: s3CorruptClient,
      }),
    });
    const s3CorruptRes = await s3CorruptApp.inject({ method: 'GET', url: '/api/spend' });
    expect(s3CorruptRes.statusCode).toBe(500);

    const s3MismatchClient = {
      send: vi.fn().mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof GetObjectCommand) {
          return {
            Body: { transformToString: async () => JSON.stringify(wrongOwnerLedger) },
            ETag: '"wrong-owner-1"',
          };
        }
        throw new Error('Unexpected S3 command');
      }),
    } as unknown as S3Client;
    const s3MismatchApp = createApp({
      authService,
      spendLedgerService: new S3SpendLedgerService({
        bucketName: 'spend-mismatch-bkt',
        s3Client: s3MismatchClient,
      }),
    });
    const s3MismatchRes = await s3MismatchApp.inject({ method: 'GET', url: '/api/spend' });
    expect(s3MismatchRes.statusCode).toBe(500);
  });

  it('keeps frontend Web Studio UI free of /api/spend references (zero UI changes)', async () => {
    const sourceFiles = await collectNonTestSourceFiles(FRONTEND_SRC_DIR);
    expect(sourceFiles.length).toBeGreaterThan(0);

    const offendingFiles: string[] = [];
    for (const filePath of sourceFiles) {
      const content = await fs.readFile(filePath, 'utf-8');
      if (content.includes('/api/spend')) {
        offendingFiles.push(path.relative(FRONTEND_SRC_DIR, filePath));
      }
    }
    expect(offendingFiles).toEqual([]);
  });
});
