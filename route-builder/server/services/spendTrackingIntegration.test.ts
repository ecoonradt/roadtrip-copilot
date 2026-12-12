import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import http from 'node:http';
import type { Socket } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import crypto from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SSMClient } from '@aws-sdk/client-ssm';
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
import type { RouteService } from './routeService.js';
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
import type { WaypointContext } from '../types/ai.js';
import type { ScoutTripContext } from '../types/scout.js';

const MOCK_CATALOG = {
  data: [
    {
      id: '~google/gemini-hydrogen-latest',
      name: 'Google: Gemini Hydrogen Latest',
      context_length: 1_048_576,
      architecture: { output_modalities: ['text'] },
      pricing: { prompt: '0.0000015', completion: '0.0000075' },
      supported_parameters: ['tools', 'response_format'],
    },
    {
      id: '~anthropic/claude-haiku-latest',
      name: 'Anthropic: Claude Haiku Latest',
      context_length: 200_000,
      architecture: { output_modalities: ['text'] },
      pricing: { prompt: '0.0000001', completion: '0.0000005' },
      supported_parameters: ['tools'],
    },
  ],
};

const sampleWaypoint: WaypointContext = {
  id: 'wp_1',
  name: 'Red Rock Vista',
  type: 'scenic_pull_off',
  targetTime: '10:30:00',
  formattedTime: '10:30 AM',
};

const sampleWaypoint2: WaypointContext = {
  id: 'wp_2',
  name: 'Pine Canyon Overlook',
  type: 'scenic_pull_off',
  targetTime: '12:00:00',
  formattedTime: '12:00 PM',
};

const sampleTripContext: ScoutTripContext = {
  tripName: 'Sedona Loop',
  date: '2026-10-20',
  origin: 'Phoenix, AZ',
  destination: 'Flagstaff, AZ',
  departureTime: '08:00:00',
  waypoints: [
    { id: 'wp_start', name: 'Phoenix', type: 'origin', lat: 33.4484, lng: -112.074, dwell_minutes: 0 },
    { id: 'wp_end', name: 'Flagstaff', type: 'destination', lat: 35.1983, lng: -111.6513, dwell_minutes: 0 },
  ],
};

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeSseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('End-to-End Spend Tracking Integration (createApp + routes + AI + tools + S3)', () => {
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
        return makeJsonResponse(MOCK_CATALOG);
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
        return makeJsonResponse(MOCK_CATALOG);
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
      // Call 3: non-streaming /api/ai/scout/chat single iteration after failed tools test or standalone chat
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
    streamIteration = 2; // next call hits branch 3 (tool call), then iteration 4 finishes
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
        return makeJsonResponse(MOCK_CATALOG);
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
        return makeJsonResponse(MOCK_CATALOG);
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

      // Iteration 2: emit partial delta then stall until client aborts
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

      // Wait briefly for server close/finally flush to complete
      await vi.waitFor(
        () => {
          expect(recordTurnSpy).toHaveBeenCalledTimes(1);
        },
        { timeout: 3_000 }
      );
      // Confirm no second delayed flush occurs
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
          // Simulate 1000ms itinerary S3 handler elapsed time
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
    // Proves spend.json PutObject was awaited BEFORE HTTP reply resolved
    expect(spendPutCompleted).toBe(true);

    // Check GET list (1 ListObjectsV2 + 1 GetObject) and GET item (1 GetObject) and DELETE (1 HeadObject + 1 DeleteObject)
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
    // Itinerary S3 ops ONLY: POST (1 PUT) + LIST (1 LIST + 1 GET) + GET (1 GET) + DELETE (1 HEAD + 1 DELETE)
    // spend.json's own 4 GetObject + 4 PutObject calls are NEVER counted!
    expect(ledger.totals.s3PutOrListOps).toBe(2);
    expect(ledger.totals.s3GetOrHeadOps).toBe(3);
    expect(ledger.totals.s3DeleteOps).toBe(1);

    // First turn (newest is index 3) had lambdaDurationMs = 1000, 1 PUT (5000), 1 Lambda req (200),
    // 1 Lambda compute (8334), 1 CF req (1000), CF egress for saveRes.body (< 500 bytes -> <= 40 nanos)
    const saveTurn = ledger.recentTurns[3]!;
    expect(saveTurn.infra.lambdaDurationMs).toBe(1000);
    expect(saveTurn.infra.s3PutOrListOps).toBe(1);
    expect(saveTurn.infra.s3GetOrHeadOps).toBe(0);
    expect(saveTurn.infra.cloudFrontEgressBytes).toBe(Buffer.byteLength(saveRes.body, 'utf-8'));
    // Exact hand-calculated infra nanos for saveTurn (duration 1000ms => 8334, lambdaReq 200, s3Put 5000, cfReq 1000, egress ~8-10)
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
        return makeJsonResponse(MOCK_CATALOG);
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

    // Hold KeyedMutex lock for local-dev@localhost so flushOnce hits LockTimeoutError (2000ms)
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

    // Generic ledger write failure must never mask an upstream 502 or 503 or corrupt SSE streams
    const failingLedger: ISpendLedgerService = {
      getLedger: vi.fn(),
      recordTurn: vi.fn().mockRejectedValue(new Error('S3 write outage')),
    };
    const badFetchAdapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: vi.fn().mockImplementation(async (url: string) => {
        if (url.endsWith('/models')) return makeJsonResponse(MOCK_CATALOG);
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

    // 503 Service Unavailable must also pass through intact despite ledger failure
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

    // SSE stream must emit token + done cleanly with zero error event when ledger persistence fails
    const sseOkAdapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: vi.fn().mockImplementation(async (url: string) => {
        if (url.endsWith('/models')) return makeJsonResponse(MOCK_CATALOG);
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
    const sseSockets: Socket[] = [];
    sseFailApp.server.on('connection', (s: Socket) => {
      sseSockets.push(s);
    });
    await sseFailApp.listen({ port: 0, host: '127.0.0.1' });
    const sseAddr = sseFailApp.server.address();
    const ssePort = typeof sseAddr === 'object' && sseAddr ? sseAddr.port : 0;

    try {
      const sseRes = await fetch(`http://127.0.0.1:${ssePort}/api/ai/scout/chat/stream`, {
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
    } finally {
      for (const s of sseSockets) {
        if (!s.destroyed) s.destroy();
      }
      await sseFailApp.close();
    }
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

    // Alice ran GET /api/itineraries -> 1 ListObjectsV2 + 1 GetObject, 0 Delete
    expect(aliceLedger.totals.s3PutOrListOps).toBe(1);
    expect(aliceLedger.totals.s3GetOrHeadOps).toBe(1);
    expect(aliceLedger.totals.s3DeleteOps).toBe(0);

    // Bob ran DELETE /api/itineraries/bob.json -> 1 HeadObject + 1 DeleteObject, 0 Put/List
    expect(bobLedger.totals.s3PutOrListOps).toBe(0);
    expect(bobLedger.totals.s3GetOrHeadOps).toBe(1);
    expect(bobLedger.totals.s3DeleteOps).toBe(1);
  });

  it('records status "success" across real HTTP POST/HEAD requests while ignoring public /api/health and unrouted 404s', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/models')) {
        return makeJsonResponse(MOCK_CATALOG);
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
    const sockets: Socket[] = [];
    app.server.on('connection', (s: Socket) => {
      sockets.push(s);
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;

    try {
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

      // Public and unrouted 404 requests must NOT add spend records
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
    } finally {
      for (const s of sockets) {
        if (!s.destroyed) s.destroy();
      }
      await app.close();
    }
  });

  it('records exact status for SSE mid-stream errors, pre-stream SSE disconnects, and non-stream Scout aborts', async () => {
    // 1) Mid-stream non-abort provider error (truncated stream with no finish_reason or usage)
    const errSseAdapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: vi.fn().mockImplementation(async (url: string) => {
        if (url.endsWith('/models')) return makeJsonResponse(MOCK_CATALOG);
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

    // 2) Pre-stream SSE client disconnect while assertAvailable is pending before headers are flushed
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
    const preSockets: Socket[] = [];
    preApp.server.on('connection', (s: Socket) => {
      preSockets.push(s);
    });
    await preApp.listen({ port: 0, host: '127.0.0.1' });
    const preAddr = preApp.server.address();
    const prePort = typeof preAddr === 'object' && preAddr ? preAddr.port : 0;

    try {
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
    } finally {
      for (const s of preSockets) {
        if (!s.destroyed) s.destroy();
      }
      await preApp.close();
    }

    // 3) Client abort on non-streaming POST /api/ai/scout/chat over real HTTP
    let enteredChatFetch!: () => void;
    const chatFetchEntered = new Promise<void>((r) => {
      enteredChatFetch = r;
    });
    const abortChatAdapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/models')) return makeJsonResponse(MOCK_CATALOG);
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
    const abortSockets: Socket[] = [];
    abortApp.server.on('connection', (s: Socket) => {
      abortSockets.push(s);
    });
    await abortApp.listen({ port: 0, host: '127.0.0.1' });
    const abortAddr = abortApp.server.address();
    const abortPort = typeof abortAddr === 'object' && abortAddr ? abortAddr.port : 0;

    try {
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
    } finally {
      for (const s of abortSockets) {
        if (!s.destroyed) s.destroy();
      }
      await abortApp.close();
    }
  });

  it('records $0 tool spend for free tools, network rejections, AbortError timeouts, and missing tool API keys', async () => {
    delete process.env.BRAVE_SEARCH_API_KEY;
    delete process.env.GOOGLE_PLACES_API_KEY;

    // 1) Network failure + timeout + free corridor tools inside one 3-iteration Scout chat turn
    let iter = 0;
    const aiFetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith('/models')) return makeJsonResponse(MOCK_CATALOG);
      iter += 1;
      if (iter === 1) {
        return makeSseResponse([
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_net_err',
                      function: {
                        name: 'search_web',
                        arguments: JSON.stringify({ query: 'flagstaff diners' }),
                      },
                    },
                    {
                      index: 1,
                      id: 'call_timeout',
                      function: {
                        name: 'resolve_and_standardize_place',
                        arguments: JSON.stringify({ query: 'Snowbowl Lodge' }),
                      },
                    },
                    {
                      index: 2,
                      id: 'call_free_snap',
                      function: {
                        name: 'snap_to_highway_corridor',
                        arguments: JSON.stringify({
                          lat: 34.8697,
                          lng: -111.761,
                        }),
                      },
                    },
                    {
                      index: 3,
                      id: 'call_free_detour',
                      function: {
                        name: 'calculate_detour_impact',
                        arguments: JSON.stringify({
                          candidate_lat: 34.8697,
                          candidate_lng: -111.761,
                          after_waypoint_id: 'wp_start',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          })}\n\n`,
          'data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}\n\n',
          'data: {"choices":[],"usage":{"prompt_tokens":150,"completion_tokens":40,"cost":0.0005}}\n\n',
          'data: [DONE]\n\n',
        ]);
      }
      if (iter === 2) {
        return makeSseResponse([
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_free_audit',
                      function: {
                        name: 'audit_corridor_waypoints',
                        arguments: JSON.stringify({
                          waypoints: [{ id: 'wp_1', name: 'Sedona', lat: 34.8697, lng: -111.761 }],
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          })}\n\n`,
          'data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}\n\n',
          'data: {"choices":[],"usage":{"prompt_tokens":200,"completion_tokens":30,"cost":0.0004}}\n\n',
          'data: [DONE]\n\n',
        ]);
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
      // Google Places stalls until ScoutToolLibrary upstreamTimeoutMs aborts it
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

    // 2) Missing API key error (SSM returns no Parameter value) -> $0 tool spend
    let noKeyIter = 0;
    const noKeyAi = new AiService({
      adapters: [
        new OpenRouterHarnessAdapter({
          apiKey: 'sk-or-v1-test',
          fetchImpl: vi.fn().mockImplementation(async (url: string) => {
            if (url.endsWith('/models')) return makeJsonResponse(MOCK_CATALOG);
            noKeyIter += 1;
            if (noKeyIter === 1) {
              return makeSseResponse([
                `data: ${JSON.stringify({
                  choices: [
                    {
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: 'call_no_brave_key',
                            function: { name: 'search_web', arguments: '{"query":"sedona"}' },
                          },
                          {
                            index: 1,
                            id: 'call_no_places_key',
                            function: {
                              name: 'resolve_and_standardize_place',
                              arguments: '{"query":"Bell Rock"}',
                            },
                          },
                        ],
                      },
                    },
                  ],
                })}\n\n`,
                'data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}\n\n',
                'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20,"cost":0.0002}}\n\n',
                'data: [DONE]\n\n',
              ]);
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
    const sockets: Socket[] = [];
    app.server.on('connection', (s: Socket) => {
      sockets.push(s);
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;

    try {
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
    } finally {
      for (const s of sockets) {
        if (!s.destroyed) s.destroy();
      }
      await app.close();
    }
  });
});
