import * as fs from 'node:fs/promises';
import http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import crypto from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SSMClient } from '@aws-sdk/client-ssm';
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { createApp } from '../app.js';
import { AiService } from './ai/aiService.js';
import { OpenRouterHarnessAdapter } from './ai/openrouter/openrouterService.js';
import { ScoutService } from './scout/scoutService.js';
import { ScoutToolLibrary } from './scout/scoutTools.js';
import type { RouteService } from './routeService.js';
import { SpendLedgerService } from './spendLedgerService.js';
import {
  MOCK_OPENROUTER_CATALOG,
  makeJsonResponse,
  makeSseResponse,
  makeToolCallSseResponse,
  sampleTripContext,
  sampleWaypoint,
  sampleWaypoint2,
  withTrackedHttpServer,
} from '../test-helpers/spendTestFixtures.js';

describe('End-to-End Spend Tracking Integration (AI, Route Scout, Tools & Aborts)', () => {
  const origEnv = { ...process.env };
  let tempDir: string;

  beforeEach(async () => {
    delete process.env.S3_STORAGE_BUCKET;
    delete process.env.AUTH_ENABLED;
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-spend-integ-'));
  });

  afterEach(async () => {
    process.env = { ...origEnv };
    await fs.rm(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('tracks single alert, batch alerts, and day title with zero AWS cost in local dev mode', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/models')) {
        return makeJsonResponse(MOCK_OPENROUTER_CATALOG);
      }
      const parsedBody = JSON.parse(String(init?.body || '{}')) as {
        messages?: Array<{ content?: string }>;
      };
      const promptText = parsedBody.messages?.[0]?.content || '';

      if (promptText.includes('Pine Canyon Overlook')) {
        return makeJsonResponse({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  wp_1: {
                    title: 'Red Rock Vista',
                    message: 'Target arrival 10:30 AM.',
                    speech: 'Approaching Red Rock Vista ahead.',
                    recommended_trigger_radius_miles: 2.0,
                  },
                  wp_2: {
                    title: 'Pine Canyon',
                    message: 'Target arrival 12:00 PM.',
                    speech: 'Approaching Pine Canyon Overlook ahead.',
                    recommended_trigger_radius_miles: 2.0,
                  },
                }),
              },
            },
          ],
          usage: { prompt_tokens: 300, completion_tokens: 90, cost: 0.00125 },
        });
      }

      if (promptText.includes('Day 1') || promptText.includes('Stops:')) {
        return makeJsonResponse({
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ title: 'Red Rock Run' }) } }],
          usage: { prompt_tokens: 50, completion_tokens: 10, cost: 0.0001 },
        });
      }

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
        usage: { prompt_tokens: 100, completion_tokens: 40, cost: 0.0005 },
      });
    });

    const adapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const aiService = new AiService({ adapters: [adapter] });
    const spendLedgerService = new SpendLedgerService({ spendDir: tempDir });
    const app = createApp({ logger: false, aiService, spendLedgerService });

    const singleRes = await app.inject({
      method: 'POST',
      url: '/api/copilot/generate',
      payload: { waypoint: sampleWaypoint },
    });
    expect(singleRes.statusCode).toBe(200);

    const batchRes = await app.inject({
      method: 'POST',
      url: '/api/copilot/generate',
      payload: { waypoints: [sampleWaypoint, sampleWaypoint2] },
    });
    expect(batchRes.statusCode).toBe(200);

    const titleRes = await app.inject({
      method: 'POST',
      url: '/api/copilot/day-title',
      payload: { dayNumber: 1, stops: [{ name: 'Phoenix' }, { name: 'Flagstaff' }] },
    });
    expect(titleRes.statusCode).toBe(200);

    const ledger = await spendLedgerService.getLedger('local-dev@localhost');
    expect(ledger.totals).toMatchObject({
      turns: 3,
      aiCalls: 3,
      unmeteredAiCalls: 0,
      inputTokens: 450,
      outputTokens: 140,
      lambdaRequests: 0,
      cloudFrontRequests: 0,
      cloudFrontEgressBytes: 0,
      aiCostNanos: 1_850_000,
      toolCostNanos: 0,
      infraCostNanos: 0,
      totalCostNanos: 1_850_000,
      aiCostUsd: '0.001850000',
      infraCostUsd: '0.000000000',
      totalCostUsd: '0.001850000',
    });

    expect(ledger.byOperation.copilot_alert?.totalCostUsd).toBe('0.000500000');
    expect(ledger.byOperation.copilot_batch_alerts?.totalCostUsd).toBe('0.001250000');
    expect(ledger.byOperation.copilot_day_title?.totalCostUsd).toBe('0.000100000');
    expect(ledger.recentTurns.map((t) => t.operation)).toEqual([
      'copilot_day_title',
      'copilot_batch_alerts',
      'copilot_alert',
    ]);
    expect(ledger.recentTurns.map((t) => t.status)).toEqual(['success', 'success', 'success']);
  });

  it('tracks multi-iteration Scout streaming and non-streaming tool loops, charging 2xx Google Places + Brave Search and $0 for free/failed tools', async () => {
    let streamIteration = 0;
    const aiFetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith('/models')) {
        return makeJsonResponse(MOCK_OPENROUTER_CATALOG);
      }
      streamIteration += 1;
      if (streamIteration === 1) {
        return makeSseResponse([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_places","function":{"name":"resolve_and_standardize_place","arguments":"{\\"query\\":\\"Maverik Flagstaff\\"}"}}]}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_brave","function":{"name":"search_web","arguments":"{\\"query\\":\\"Sedona scenic stops\\"}"}}]}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":2,"id":"call_propose","function":{"name":"propose_waypoint_actions","arguments":"{\\"actions\\":[{\\"action\\":\\"add_waypoint\\",\\"insertAfterWaypointId\\":\\"wp_start\\",\\"name\\":\\"Bell Rock\\",\\"place_name\\":\\"Bell Rock\\",\\"type\\":\\"scenic_pull_off\\",\\"lat\\":34.8005,\\"lng\\":-111.7667,\\"dwell_minutes\\":15,\\"reason\\":\\"Scenic red rock overlook.\\",\\"notification\\":{\\"title\\":\\"Bell Rock\\",\\"message\\":\\"Approaching Bell Rock\\",\\"speech\\":\\"Approaching Bell Rock scenic pull-off ahead.\\"}}]}"}}]}}]}\n\n',
          'data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}\n\n',
          'data: {"choices":[],"usage":{"prompt_tokens":250,"completion_tokens":60,"prompt_tokens_details":{"cached_tokens":50},"cost":0.0008}}\n\n',
          'data: [DONE]\n\n',
        ]);
      }
      if (streamIteration === 2) {
        return makeSseResponse([
          'data: {"choices":[{"delta":{"content":"Here are your verified stops."}}]}\n\n',
          'data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\n',
          'data: {"choices":[],"usage":{"prompt_tokens":400,"completion_tokens":80,"prompt_tokens_details":{"cached_tokens":100},"cost":0.0012}}\n\n',
          'data: [DONE]\n\n',
        ]);
      }
      return makeSseResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_places_fail","function":{"name":"resolve_and_standardize_place","arguments":"{\\"query\\":\\"Bad Place\\"}"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_brave_fail","function":{"name":"search_web","arguments":"{\\"query\\":\\"Failing query\\"}"}}]}}]}\n\n',
        'data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20,"cost":0.0002}}\n\n',
        'data: [DONE]\n\n',
      ]);
    });

    let failTools = false;
    const toolFetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (failTools) {
        return new Response('Upstream error', { status: url.includes('googleapis') ? 429 : 500 });
      }
      if (url.includes('places.googleapis.com')) {
        return makeJsonResponse({
          places: [
            {
              id: 'ChIJU-n6g1cMK4cRy5T6Z8-Jq9Q',
              displayName: { text: 'Maverik' },
              formattedAddress: '1000 W Route 66, Flagstaff, AZ',
              location: { latitude: 35.195, longitude: -111.665 },
            },
          ],
        });
      }
      if (url.includes('api.search.brave.com')) {
        return makeJsonResponse({
          web: { results: [{ title: 'Sedona', url: 'https://example.com', description: 'Red rocks' }] },
        });
      }
      return makeJsonResponse({});
    });

    const adapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: aiFetchMock as unknown as typeof fetch,
    });
    const aiService = new AiService({ adapters: [adapter] });
    const toolLibrary = new ScoutToolLibrary({
      googlePlacesApiKey: 'gp-key',
      braveSearchApiKey: 'brave-key',
      fetchImpl: toolFetchMock as unknown as typeof fetch,
    });
    const scoutService = new ScoutService({ aiService, toolLibrary });
    const spendLedgerService = new SpendLedgerService({ spendDir: tempDir });
    const app = createApp({ logger: false, aiService, scoutService, spendLedgerService });

    const streamRes = await app.inject({
      method: 'POST',
      url: '/api/ai/scout/chat/stream',
      payload: {
        scope: { type: 'day', dayNumber: 1 },
        messages: [{ role: 'user', content: 'Find fuel and scenic stops' }],
        tripContext: sampleTripContext,
      },
    });
    expect(streamRes.statusCode).toBe(200);

    const ledgerAfterStream = await spendLedgerService.getLedger('local-dev@localhost');
    expect(ledgerAfterStream.totals).toMatchObject({
      turns: 1,
      aiCalls: 2,
      unmeteredAiCalls: 0,
      inputTokens: 650,
      outputTokens: 140,
      cacheReadInputTokens: 150,
      googlePlacesCalls: 1,
      braveSearchCalls: 1,
      lambdaRequests: 0,
      cloudFrontRequests: 0,
      cloudFrontEgressBytes: 0,
      aiCostNanos: 2_000_000,
      toolCostNanos: 40_000_000,
      infraCostNanos: 0,
      totalCostNanos: 42_000_000,
      aiCostUsd: '0.002000000',
      toolCostUsd: '0.040000000',
      infraCostUsd: '0.000000000',
      totalCostUsd: '0.042000000',
    });
    expect(ledgerAfterStream.recentTurns[0]?.status).toBe('success');

    // Non-streaming /api/ai/scout/chat when paid tools return HTTP 429 / 500 -> $0 tool cost
    failTools = true;
    streamIteration = 2;
    aiFetchMock.mockImplementationOnce(async () =>
      makeSseResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_places_fail","function":{"name":"resolve_and_standardize_place","arguments":"{\\"query\\":\\"Bad Place\\"}"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_brave_fail","function":{"name":"search_web","arguments":"{\\"query\\":\\"Failing query\\"}"}}]}}]}\n\n',
        'data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20,"cost":0.0002}}\n\n',
        'data: [DONE]\n\n',
      ])
    ).mockImplementationOnce(async () =>
      makeSseResponse([
        'data: {"choices":[{"delta":{"content":"Recovered without external tools."}}]}\n\n',
        'data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":150,"completion_tokens":30,"cost":0.0002}}\n\n',
        'data: [DONE]\n\n',
      ])
    );

    const chatRes = await app.inject({
      method: 'POST',
      url: '/api/ai/scout/chat',
      payload: {
        scope: { type: 'day', dayNumber: 1 },
        messages: [{ role: 'user', content: 'Check route' }],
        tripContext: sampleTripContext,
      },
    });
    expect(chatRes.statusCode).toBe(200);

    const ledgerAfterChat = await spendLedgerService.getLedger('local-dev@localhost');
    expect(ledgerAfterChat.totals.turns).toBe(2);
    expect(ledgerAfterChat.recentTurns[0]).toMatchObject({
      operation: 'scout_chat',
      status: 'success',
      aiCalls: 2,
      googlePlacesCalls: 0,
      braveSearchCalls: 0,
      aiCostNanos: 400_000,
      toolCostNanos: 0,
      totalCostNanos: 400_000,
      totalCostUsd: '0.000400000',
    });
  });

  it('captures AI usage on mid-turn HTTP 502 error without masking upstream error status', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith('/models')) {
        return makeJsonResponse(MOCK_OPENROUTER_CATALOG);
      }
      return makeJsonResponse({
        choices: [{ finish_reason: 'stop', message: { content: 'Not valid JSON at all' } }],
        usage: { prompt_tokens: 40, completion_tokens: 5, cost: 0.0003 },
      });
    });

    const adapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const spendLedgerService = new SpendLedgerService({ spendDir: tempDir });
    const app = createApp({
      logger: false,
      aiService: new AiService({ adapters: [adapter] }),
      spendLedgerService,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/copilot/generate',
      payload: { waypoint: sampleWaypoint },
    });
    expect(res.statusCode).toBe(502);

    const ledger = await spendLedgerService.getLedger('local-dev@localhost');
    expect(ledger.totals.turns).toBe(1);
    expect(ledger.recentTurns[0]).toMatchObject({
      operation: 'copilot_alert',
      status: 'error',
      aiCalls: 1,
      unmeteredAiCalls: 0,
      aiCostNanos: 300_000,
      totalCostNanos: 300_000,
      totalCostUsd: '0.000300000',
    });
  });

  it('records aborted SSE turns AT MOST ONCE with status: "aborted", clears keep-alive interval, and preserves prior iteration/tool usage', async () => {
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    let enterIter2!: () => void;
    const iter2Started = new Promise<void>((resolve) => {
      enterIter2 = resolve;
    });

    let callNum = 0;
    const aiFetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/models')) {
        return makeJsonResponse(MOCK_OPENROUTER_CATALOG);
      }
      callNum += 1;
      if (callNum === 1) {
        return makeSseResponse([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_search","function":{"name":"search_web","arguments":"{\\"query\\":\\"Flagstaff weather\\"}"}}]}}]}\n\n',
          'data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}\n\n',
          'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20,"cost":0.0004}}\n\n',
          'data: [DONE]\n\n',
        ]);
      }

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Partial..."}}]}\n\n'));
          enterIter2();
          init?.signal?.addEventListener(
            'abort',
            () => {
              controller.error(new Error('Aborted by client'));
            },
            { once: true }
          );
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });

    const toolFetchMock = vi.fn().mockResolvedValue(
      makeJsonResponse({
        web: { results: [{ title: 'Weather', url: 'https://example.com', description: 'Sunny' }] },
      })
    );

    const adapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: aiFetchMock as unknown as typeof fetch,
    });
    const aiService = new AiService({ adapters: [adapter] });
    const toolLibrary = new ScoutToolLibrary({
      braveSearchApiKey: 'brave-key',
      fetchImpl: toolFetchMock as unknown as typeof fetch,
    });
    const scoutService = new ScoutService({ aiService, toolLibrary });
    const spendLedgerService = new SpendLedgerService({ spendDir: tempDir });
    const recordTurnSpy = vi.spyOn(spendLedgerService, 'recordTurn');

    const app = createApp({
      logger: false,
      aiService,
      scoutService,
      spendLedgerService,
      keepAliveIntervalMs: 15,
    });

    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      let receivedPartial!: () => void;
      const gotPartial = new Promise<void>((resolve) => {
        receivedPartial = resolve;
      });

      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/api/ai/scout/chat/stream',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      req.on('error', () => undefined);
      req.on('response', (res) => {
        let buf = '';
        res.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf-8');
          if (buf.includes('Partial...')) {
            receivedPartial();
          }
        });
      });

      req.end(
        JSON.stringify({
          scope: { type: 'day', dayNumber: 1 },
          messages: [{ role: 'user', content: 'Check Flagstaff weather' }],
          tripContext: sampleTripContext,
        })
      );

      await Promise.all([iter2Started, gotPartial]);
      req.destroy();

      await vi.waitFor(
        () => {
          expect(recordTurnSpy).toHaveBeenCalledTimes(1);
        },
        { timeout: 3_000 }
      );
      await new Promise((r) => setTimeout(r, 60));
      expect(recordTurnSpy).toHaveBeenCalledTimes(1);
      expect(clearIntervalSpy).toHaveBeenCalled();

      const ledger = await spendLedgerService.getLedger('local-dev@localhost');
      expect(ledger.totals.turns).toBe(1);
      expect(ledger.recentTurns).toHaveLength(1);
      expect(ledger.recentTurns[0]).toMatchObject({
        operation: 'scout_chat',
        status: 'aborted',
        aiCalls: 2,
        unmeteredAiCalls: 1,
        braveSearchCalls: 1,
        aiCostNanos: 400_000,
        toolCostNanos: 5_000_000,
        infraCostNanos: 0,
        totalCostNanos: 5_400_000,
        totalCostUsd: '0.005400000',
      });
    } finally {
      await app.close();
    }
  });

  it('records cloud-mode SSE CloudFront egress bytes and Lambda/CF request costs, and clears keep-alive timer in finally while socket stays open', async () => {
    process.env.S3_STORAGE_BUCKET = 'cloud-sse-bucket';

    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');

    const store = new Map<string, { body: string; etag: string }>();
    const s3Send = vi.fn().mockImplementation(async (cmd: unknown) => {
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
      throw new Error('Unexpected S3 command');
    });

    const aiFetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith('/models')) return makeJsonResponse(MOCK_OPENROUTER_CATALOG);
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"Enjoy Oak Creek Canyon."}}]}\n\n',
        'data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":90,"completion_tokens":20,"cost":0.0002}}\n\n',
        'data: [DONE]\n\n',
      ]);
    });

    const adapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: aiFetchMock as unknown as typeof fetch,
    });
    const aiService = new AiService({ adapters: [adapter] });
    const scoutService = new ScoutService({ aiService, toolLibrary: new ScoutToolLibrary() });
    const spendLedgerService = new SpendLedgerService({
      s3Bucket: 'cloud-sse-bucket',
      s3Client: { send: s3Send } as unknown as S3Client,
    });

    const app = createApp({
      logger: false,
      aiService,
      scoutService,
      spendLedgerService,
      keepAliveIntervalMs: 60_123,
    });
    const agent = new http.Agent({ keepAlive: true });
    try {
      await withTrackedHttpServer(app, async ({ port }) => {
        const { status, body: sseBody } = await new Promise<{ status: number; body: string }>(
          (resolve, reject) => {
            const req = http.request(
              {
                host: '127.0.0.1',
                port,
                path: '/api/ai/scout/chat/stream',
                method: 'POST',
                agent,
                headers: {
                  'Content-Type': 'application/json',
                  Connection: 'keep-alive',
                },
              },
              (res) => {
                let text = '';
                res.setEncoding('utf-8');
                res.on('data', (chunk: string) => {
                  text += chunk;
                });
                res.on('end', () => {
                  resolve({ status: res.statusCode ?? 0, body: text });
                });
                res.on('error', reject);
              }
            );
            req.on('error', reject);
            req.end(
              JSON.stringify({
                scope: { type: 'day', dayNumber: 1 },
                messages: [{ role: 'user', content: 'Say hello' }],
                tripContext: sampleTripContext,
              })
            );
          }
        );

        expect(status).toBe(200);
        const expectedBytes = Buffer.byteLength(sseBody, 'utf-8');
        expect(expectedBytes).toBeGreaterThan(0);

        // Pin finally-side clearKeepAlive() while the keep-alive socket is still open in agent.freeSockets
        const keepAliveCallIndex = setIntervalSpy.mock.calls.findIndex(
          ([, delay]) => delay === 60_123
        );
        expect(keepAliveCallIndex).toBeGreaterThanOrEqual(0);
        const keepAliveTimerId = setIntervalSpy.mock.results[keepAliveCallIndex]?.value;
        expect(keepAliveTimerId).toBeDefined();
        expect(clearIntervalSpy).toHaveBeenCalledWith(keepAliveTimerId);
        expect(Object.keys(agent.freeSockets).length).toBeGreaterThan(0);

        const ledger = await spendLedgerService.getLedger('local-dev@localhost');
        expect(ledger.totals.turns).toBe(1);
        expect(ledger.recentTurns[0]?.infra.lambdaRequests).toBe(1);
        expect(ledger.recentTurns[0]?.infra.cloudFrontRequests).toBe(1);
        expect(ledger.recentTurns[0]?.infra.cloudFrontEgressBytes).toBe(expectedBytes);
        expect(ledger.recentTurns[0]?.infra.costNanos).toBeGreaterThanOrEqual(1_200);
      });
    } finally {
      agent.destroy();
    }
  });

  it('records exact status for SSE mid-stream errors, pre-stream SSE disconnects, and non-stream Scout aborts', async () => {
    const errSseAdapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: vi.fn().mockImplementation(async (url: string) => {
        if (url.endsWith('/models')) return makeJsonResponse(MOCK_OPENROUTER_CATALOG);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const encoder = new TextEncoder();
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Part"}}]}\n\n'));
            controller.error(new Error('Upstream socket reset'));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }) as unknown as typeof fetch,
    });
    const errAi = new AiService({ adapters: [errSseAdapter] });
    const errScout = new ScoutService({ aiService: errAi, toolLibrary: new ScoutToolLibrary() });
    const errLedger = new SpendLedgerService({ spendDir: path.join(tempDir, 'sse-err') });
    const errApp = createApp({
      logger: false,
      aiService: errAi,
      scoutService: errScout,
      spendLedgerService: errLedger,
    });
    const errRes = await errApp.inject({
      method: 'POST',
      url: '/api/ai/scout/chat/stream',
      payload: {
        scope: { type: 'day', dayNumber: 1 },
        messages: [{ role: 'user', content: 'Stream error test' }],
        tripContext: sampleTripContext,
      },
    });
    expect(errRes.statusCode).toBe(200);
    expect(errRes.body).toContain('event: error');
    const errLedgerData = await errLedger.getLedger('local-dev@localhost');
    expect(errLedgerData.totals.turns).toBe(1);
    expect(errLedgerData.totals.aiCalls).toBe(1);
    expect(errLedgerData.totals.unmeteredAiCalls).toBe(1);
    expect(errLedgerData.totals.aiCostNanos).toBe(0);
    expect(errLedgerData.recentTurns[0]?.status).toBe('error');

    // Pre-stream SSE client disconnect while assertAvailable is pending before headers are flushed
    let enterPreStream!: () => void;
    const preStreamEntered = new Promise<void>((r) => {
      enterPreStream = r;
    });
    const blockingScout = new ScoutService({
      aiService: new AiService({
        adapters: [new OpenRouterHarnessAdapter({ apiKey: 'sk-or-v1-test' })],
      }),
      toolLibrary: new ScoutToolLibrary(),
    });
    vi.spyOn(blockingScout, 'assertAvailable').mockImplementation(
      async () =>
        new Promise<void>((resolve) => {
          enterPreStream();
          setTimeout(resolve, 2_000);
        })
    );
    const preStreamLedger = new SpendLedgerService({ spendDir: path.join(tempDir, 'pre-stream') });
    const preRecordSpy = vi.spyOn(preStreamLedger, 'recordTurn');
    const preApp = createApp({
      logger: false,
      scoutService: blockingScout,
      spendLedgerService: preStreamLedger,
    });
    await withTrackedHttpServer(preApp, async ({ port: prePort }) => {
      const preReq = http.request({
        host: '127.0.0.1',
        port: prePort,
        path: '/api/ai/scout/chat/stream',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      preReq.on('error', () => undefined);
      preReq.end(
        JSON.stringify({
          scope: { type: 'day', dayNumber: 1 },
          messages: [{ role: 'user', content: 'Pre-stream abort' }],
          tripContext: sampleTripContext,
        })
      );

      await preStreamEntered;
      preReq.destroy();

      await vi.waitFor(
        () => {
          expect(preRecordSpy).toHaveBeenCalledTimes(1);
        },
        { timeout: 3_000 }
      );
      const preData = await preStreamLedger.getLedger('local-dev@localhost');
      expect(preData.totals.turns).toBe(1);
      expect(preData.totals.aiCalls).toBe(0);
      expect(preData.recentTurns[0]?.status).toBe('aborted');
    });

    // Client abort on non-streaming POST /api/ai/scout/chat over real HTTP
    let enteredChatFetch!: () => void;
    const chatFetchEntered = new Promise<void>((r) => {
      enteredChatFetch = r;
    });
    const abortChatAdapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/models')) return makeJsonResponse(MOCK_OPENROUTER_CATALOG);
        return new Promise<Response>((_resolve, reject) => {
          enteredChatFetch();
          init?.signal?.addEventListener(
            'abort',
            () => reject(new Error('Request aborted by client')),
            { once: true }
          );
        });
      }) as unknown as typeof fetch,
    });
    const abortAi = new AiService({ adapters: [abortChatAdapter] });
    const abortScout = new ScoutService({ aiService: abortAi, toolLibrary: new ScoutToolLibrary() });
    const abortLedger = new SpendLedgerService({ spendDir: path.join(tempDir, 'non-stream-abort') });
    const abortRecordSpy = vi.spyOn(abortLedger, 'recordTurn');
    const abortApp = createApp({
      logger: false,
      aiService: abortAi,
      scoutService: abortScout,
      spendLedgerService: abortLedger,
    });
    await withTrackedHttpServer(abortApp, async ({ port: abortPort }) => {
      const chatReq = http.request({
        host: '127.0.0.1',
        port: abortPort,
        path: '/api/ai/scout/chat',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      chatReq.on('error', () => undefined);
      chatReq.end(
        JSON.stringify({
          scope: { type: 'day', dayNumber: 1 },
          messages: [{ role: 'user', content: 'Abort non-stream chat' }],
          tripContext: sampleTripContext,
        })
      );

      await chatFetchEntered;
      chatReq.destroy();

      await vi.waitFor(
        () => {
          expect(abortRecordSpy).toHaveBeenCalledTimes(1);
        },
        { timeout: 3_000 }
      );
      const abortData = await abortLedger.getLedger('local-dev@localhost');
      expect(abortData.totals.turns).toBe(1);
      expect(abortData.totals.aiCalls).toBe(1);
      expect(abortData.totals.unmeteredAiCalls).toBe(1);
      expect(abortData.recentTurns[0]?.status).toBe('aborted');
    });
  });

  it('records $0 tool spend for free tools, network rejections, AbortError timeouts, and missing tool API keys, and error-isolates throwing onToolUsage', async () => {
    delete process.env.BRAVE_SEARCH_API_KEY;
    delete process.env.GOOGLE_PLACES_API_KEY;

    let iter = 0;
    const aiFetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith('/models')) return makeJsonResponse(MOCK_OPENROUTER_CATALOG);
      iter += 1;
      if (iter === 1) {
        return makeToolCallSseResponse(
          [
            { id: 'call_net_err', name: 'search_web', args: { query: 'flagstaff diners' } },
            {
              id: 'call_timeout',
              name: 'resolve_and_standardize_place',
              args: { query: 'Snowbowl Lodge' },
            },
            {
              id: 'call_free_snap',
              name: 'snap_to_highway_corridor',
              args: { lat: 34.8697, lng: -111.761 },
            },
            {
              id: 'call_free_detour',
              name: 'calculate_detour_impact',
              args: {
                candidate_lat: 34.8697,
                candidate_lng: -111.761,
                after_waypoint_id: 'wp_start',
              },
            },
          ],
          { prompt_tokens: 150, completion_tokens: 40, cost: 0.0005 }
        );
      }
      if (iter === 2) {
        return makeToolCallSseResponse(
          [
            {
              id: 'call_free_audit',
              name: 'audit_corridor_waypoints',
              args: { waypoints: [{ id: 'wp_1', name: 'Sedona', lat: 34.8697, lng: -111.761 }] },
            },
          ],
          { prompt_tokens: 200, completion_tokens: 30, cost: 0.0004 }
        );
      }
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"Analyzed corridor safely."}}]}\n\n',
        'data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":220,"completion_tokens":25,"cost":0.0003}}\n\n',
        'data: [DONE]\n\n',
      ]);
    });

    const flakyToolFetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('search.brave.com')) {
        return Promise.reject(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
      }
      if (url.includes('project-osrm.org')) {
        return Promise.resolve(
          makeJsonResponse({
            code: 'Ok',
            waypoints: [{ location: [-111.761, 34.8697], name: 'AZ-179' }],
          })
        );
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
          { once: true }
        );
      });
    });

    const mockRouteService = {
      getRoute: vi.fn().mockResolvedValue({
        distanceMiles: 145.2,
        durationMinutes: 132,
        coordinates: [
          [33.4484, -112.074],
          [35.1983, -111.6513],
        ],
      }),
    };

    const adapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: aiFetchMock as unknown as typeof fetch,
    });
    const aiService = new AiService({ adapters: [adapter] });
    const toolLibrary = new ScoutToolLibrary({
      braveSearchApiKey: 'brave-key',
      googlePlacesApiKey: 'places-key',
      upstreamTimeoutMs: 25,
      routeService: mockRouteService as unknown as RouteService,
      fetchImpl: flakyToolFetch as unknown as typeof fetch,
    });
    const snapSpy = vi.spyOn(toolLibrary, 'snapToHighwayCorridor');
    const detourSpy = vi.spyOn(toolLibrary, 'calculateDetourImpact');
    const auditSpy = vi.spyOn(toolLibrary, 'auditCorridorWaypoints');
    const scoutService = new ScoutService({ aiService, toolLibrary });
    const spendLedgerService = new SpendLedgerService({ spendDir: path.join(tempDir, 'tools-fail') });

    const app1 = createApp({ logger: false, aiService, scoutService, spendLedgerService });
    const res1 = await app1.inject({
      method: 'POST',
      url: '/api/ai/scout/chat',
      payload: {
        scope: { type: 'day', dayNumber: 1 },
        messages: [{ role: 'user', content: 'Audit Sedona detour' }],
        tripContext: sampleTripContext,
      },
    });
    expect(res1.statusCode).toBe(200);
    expect(mockRouteService.getRoute).toHaveBeenCalledTimes(3);
    expect(flakyToolFetch).toHaveBeenCalledWith(
      expect.stringContaining('project-osrm.org/nearest'),
      expect.anything()
    );
    await expect(snapSpy.mock.results[0]?.value).resolves.toMatchObject({
      snapped_road_name: 'AZ-179',
      snapped_lat: 34.8697,
      snapped_lng: -111.761,
    });
    await expect(detourSpy.mock.results[0]?.value).resolves.toMatchObject({
      after_waypoint_id: 'wp_start',
      added_distance_miles: 0,
    });
    await expect(auditSpy.mock.results[0]?.value).resolves.toMatchObject({ waypoint_count: 2 });

    // Missing API key error (SSM returns no Parameter value) -> $0 tool spend
    let noKeyIter = 0;
    const noKeyAi = new AiService({
      adapters: [
        new OpenRouterHarnessAdapter({
          apiKey: 'sk-or-v1-test',
          fetchImpl: vi.fn().mockImplementation(async (url: string) => {
            if (url.endsWith('/models')) return makeJsonResponse(MOCK_OPENROUTER_CATALOG);
            noKeyIter += 1;
            if (noKeyIter === 1) {
              return makeToolCallSseResponse(
                [
                  { id: 'call_no_brave_key', name: 'search_web', args: { query: 'sedona' } },
                  {
                    id: 'call_no_places_key',
                    name: 'resolve_and_standardize_place',
                    args: { query: 'Bell Rock' },
                  },
                ],
                { prompt_tokens: 100, completion_tokens: 20, cost: 0.0002 }
              );
            }
            return makeSseResponse([
              'data: {"choices":[{"delta":{"content":"Done."}}]}\n\n',
              'data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\n',
              'data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":10,"cost":0.0001}}\n\n',
              'data: [DONE]\n\n',
            ]);
          }) as unknown as typeof fetch,
        }),
      ],
    });
    const noKeyTools = new ScoutToolLibrary({
      ssmClient: { send: async () => ({}) } as unknown as SSMClient,
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });
    const app2 = createApp({
      logger: false,
      aiService: noKeyAi,
      scoutService: new ScoutService({ aiService: noKeyAi, toolLibrary: noKeyTools }),
      spendLedgerService,
    });
    const res2 = await app2.inject({
      method: 'POST',
      url: '/api/ai/scout/chat',
      payload: {
        scope: { type: 'day', dayNumber: 1 },
        messages: [{ role: 'user', content: 'Find Bell Rock' }],
        tripContext: sampleTripContext,
      },
    });
    expect(res2.statusCode).toBe(200);

    const ledger = await spendLedgerService.getLedger('local-dev@localhost');
    expect(ledger.totals.turns).toBe(2);
    expect(ledger.totals.aiCalls).toBe(5);
    expect(ledger.totals.googlePlacesCalls).toBe(0);
    expect(ledger.totals.braveSearchCalls).toBe(0);
    expect(ledger.totals.toolCostNanos).toBe(0);
    expect(ledger.totals.toolCostUsd).toBe('0.000000000');
    expect(ledger.totals.aiCostNanos).toBe(1_500_000);
    expect(ledger.totals.totalCostUsd).toBe('0.001500000');

    // Throwing onToolUsage callback must be error-isolated and not break HTTP 2xx tool results
    const isolatedLibrary = new ScoutToolLibrary({
      braveSearchApiKey: 'brave-key',
      fetchImpl: vi.fn().mockResolvedValue(
        makeJsonResponse({
          web: { results: [{ title: 'Oak Creek', url: 'https://example.com', description: 'Creek' }] },
        })
      ) as unknown as typeof fetch,
    });
    const isolatedResult = await isolatedLibrary.executeTool(
      'search_web',
      { query: 'oak creek' },
      {
        tripContext: sampleTripContext,
        onToolUsage: () => {
          throw new Error('metering callback exploded');
        },
      }
    );
    expect(isolatedResult).toMatchObject({
      query: 'oak creek',
      results: [{ title: 'Oak Creek', url: 'https://example.com', snippet: 'Creek' }],
    });
  });
});
