import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createApp } from '../app.js';
import type { SSMClient } from '@aws-sdk/client-ssm';
import { createDefaultAiService } from '../services/ai/aiRegistry.js';
import { AiService } from '../services/ai/aiService.js';
import {
  OpenRouterHarnessAdapter,
  DEFAULT_OPENROUTER_SCOUT_MODEL_ID,
  DEFAULT_OPENROUTER_COPYWRITER_MODEL_ID,
  DEFAULT_ENABLED_OPENROUTER_MODEL_IDS,
} from '../services/ai/openrouter/openrouterService.js';
import { ScoutService } from '../services/scout/scoutService.js';
import type { WaypointContext } from '../types/ai.js';
import type { ScoutTripContext } from '../types/scout.js';

const MOCK_OPENROUTER_CATALOG = {
  data: [
    {
      id: '~google/gemini-hydrogen-latest',
      name: 'Google: Gemini Hydrogen Latest',
      description: 'Default Route Scout model',
      context_length: 1_048_576,
      architecture: { output_modalities: ['text'] },
      pricing: { prompt: '0.0000015', completion: '0.0000075' },
      supported_parameters: ['tools', 'response_format'],
    },
    {
      id: '~anthropic/claude-haiku-latest',
      name: 'Anthropic: Claude Haiku Latest',
      description: 'Default copywriter model',
      context_length: 200_000,
      architecture: { output_modalities: ['text'] },
      pricing: { prompt: '0.0000001', completion: '0.0000005' },
      supported_parameters: ['tools'],
    },
    {
      id: 'anthropic/claude-sonnet-5.5',
      name: 'Anthropic: Claude Sonnet 5.5',
      description: 'Mid-tier reasoning model',
      context_length: 200_000,
      architecture: { output_modalities: ['text'] },
      pricing: { prompt: '0.000002', completion: '0.00001' },
      supported_parameters: ['tools'],
    },
    {
      id: 'meta-llama/llama-4-text-only',
      name: 'Meta: Llama 4 Text Only',
      description: 'Copywriter-only model without tool calling',
      context_length: 128_000,
      architecture: { output_modalities: ['text'] },
      pricing: { prompt: '0.0000002', completion: '0.0000004' },
      supported_parameters: ['temperature'],
    },
  ],
};

const sampleWaypoint: WaypointContext = {
  id: 'wp_sedona_bell_rock',
  name: 'Sedona Red Rock Vistas (Bell Rock)',
  type: 'scenic_pull_off',
  targetTime: '16:30:00',
  formattedTime: '4:30 PM',
  approachHighway: 'AZ-179 North',
  notes: 'Bell Rock scenic pull-off for photo views',
};

const sampleTripContext: ScoutTripContext = {
  tripName: 'Arizona Scenic Run',
  date: '2026-10-20',
  origin: 'Phoenix, AZ',
  destination: 'Flagstaff, AZ',
  departureTime: '08:00:00',
  waypoints: [
    {
      id: 'wp_origin',
      name: 'Phoenix Departure',
      type: 'origin',
      lat: 33.4484,
      lng: -112.074,
    },
  ],
};

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeSseResponse(chunks: string[], status = 200): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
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

describe('OpenRouter Fastify routes', () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.OPENROUTER_API_KEY;
  });

  afterEach(() => {
    process.env = { ...origEnv };
    vi.restoreAllMocks();
  });

  it('GET /api/ai/status returns available: true, engine: "openrouter", models, and defaults', async () => {
    const fetchMock = vi.fn().mockResolvedValue(makeJsonResponse(MOCK_OPENROUTER_CATALOG));
    const adapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const app = createApp({ logger: false, aiService: new AiService({ adapters: [adapter] }) });

    const res = await app.inject({ method: 'GET', url: '/api/ai/status' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.available).toBe(true);
    expect(body.engine).toBe('openrouter');
    expect(body.providerName).toBe('OpenRouter');
    expect(body.models).toHaveLength(4);
    expect(body.defaultScoutModelId).toBe(DEFAULT_OPENROUTER_SCOUT_MODEL_ID);
    expect(body.defaultCopywriterModelId).toBe(DEFAULT_OPENROUTER_COPYWRITER_MODEL_ID);
    expect(body.defaultEnabledModelIds).toEqual(
      DEFAULT_ENABLED_OPENROUTER_MODEL_IDS.filter((id) =>
        MOCK_OPENROUTER_CATALOG.data.some((m) => m.id === id)
      )
    );
  });

  it('GET /api/ai/status returns HTTP 503 when OpenRouter catalog is unreachable', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('Upstream error', { status: 502 }));
    const adapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const app = createApp({ logger: false, aiService: new AiService({ adapters: [adapter] }) });

    const res = await app.inject({ method: 'GET', url: '/api/ai/status' });
    expect(res.statusCode).toBe(503);
    expect(res.json().available).toBe(false);
    expect(res.json().engine).toBe('openrouter');
  });

  it('POST /api/copilot/generate and /api/copilot/day-title invoke OpenRouter and return engine: "openrouter"', async () => {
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
                title: 'Sedona Bell Rock',
                message: 'Target arrival: 4:30 PM.\nScenic pull-off ahead.',
                speech: 'Approaching Bell Rock scenic pull-off ahead on Highway 179.',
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
    const app = createApp({ logger: false, aiService: new AiService({ adapters: [adapter] }) });

    const singleRes = await app.inject({
      method: 'POST',
      url: '/api/copilot/generate',
      payload: { waypoint: sampleWaypoint },
    });
    expect(singleRes.statusCode).toBe(200);
    expect(singleRes.json().engine).toBe('openrouter');
    expect(singleRes.json().title).toBe('Sedona Bell Rock');

    const titleMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith('/models')) {
        return makeJsonResponse(MOCK_OPENROUTER_CATALOG);
      }
      return makeJsonResponse({
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ title: 'Red Rock Drive' }) } }],
        usage: { prompt_tokens: 50, completion_tokens: 10, cost: 0.0001 },
      });
    });
    const titleAdapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: titleMock as unknown as typeof fetch,
    });
    const titleApp = createApp({ logger: false, aiService: new AiService({ adapters: [titleAdapter] }) });

    const titleRes = await titleApp.inject({
      method: 'POST',
      url: '/api/copilot/day-title',
      payload: { dayNumber: 1, stops: [{ name: 'Phoenix' }, { name: 'Sedona' }] },
    });
    expect(titleRes.statusCode).toBe(200);
    expect(titleRes.json()).toEqual({ title: 'Red Rock Drive', engine: 'openrouter' });
  });

  it('rejects unknown or tool-incapable models on Scout with HTTP 400', async () => {
    const fetchMock = vi.fn().mockResolvedValue(makeJsonResponse(MOCK_OPENROUTER_CATALOG));
    const adapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const aiService = new AiService({ adapters: [adapter] });
    const app = createApp({
      logger: false,
      aiService,
      scoutService: new ScoutService(aiService),
    });

    const invalidRes = await app.inject({
      method: 'POST',
      url: '/api/copilot/generate',
      payload: { waypoint: sampleWaypoint, modelId: 'does-not/exist' },
    });
    expect(invalidRes.statusCode).toBe(400);

    const nonToolRes = await app.inject({
      method: 'POST',
      url: '/api/ai/scout/chat/stream',
      payload: {
        scope: { type: 'day', dayNumber: 1 },
        messages: [{ role: 'user', content: 'Audit route' }],
        tripContext: sampleTripContext,
        modelId: 'meta-llama/llama-4-text-only',
      },
    });
    expect(nonToolRes.statusCode).toBe(400);
    expect(nonToolRes.json().error).toContain('does not support tool calling');
  });

  it('POST /api/ai/scout/chat/stream emits done event with engine: "openrouter"', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith('/models')) {
        return makeJsonResponse(MOCK_OPENROUTER_CATALOG);
      }
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"Your route pacing looks solid."}}]}\n\n',
        'data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":80,"completion_tokens":15,"cost":0.0002}}\n\n',
        'data: [DONE]\n\n',
      ]);
    });

    const adapter = new OpenRouterHarnessAdapter({
      apiKey: 'sk-or-v1-test',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const aiService = new AiService({ adapters: [adapter] });
    const app = createApp({
      logger: false,
      aiService,
      scoutService: new ScoutService(aiService),
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/ai/scout/chat/stream',
      payload: {
        scope: { type: 'day', dayNumber: 1 },
        messages: [{ role: 'user', content: 'How is our pace?' }],
        tripContext: sampleTripContext,
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('event: delta');
    expect(res.body).toContain('"engine":"openrouter"');
  });

  it('wires OpenRouterHarnessAdapter as primary adapter in createDefaultAiService()', () => {
    const defaultService = createDefaultAiService();
    const adapter = defaultService.getAdapterFor();
    expect(adapter).toBeInstanceOf(OpenRouterHarnessAdapter);
    expect(adapter.id).toBe('openrouter');
  });

  it('returns HTTP 503 JSON (without SSE flush) across all AI endpoints when OPENROUTER_API_KEY is missing', async () => {
    const fetchMock = vi.fn().mockResolvedValue(makeJsonResponse(MOCK_OPENROUTER_CATALOG));
    const ssmMock = {
      send: vi.fn().mockResolvedValue({ Parameters: [] }),
    };
    const adapter = new OpenRouterHarnessAdapter({
      fetchImpl: fetchMock as unknown as typeof fetch,
      ssmClient: ssmMock as unknown as SSMClient,
    });
    const aiService = new AiService({ adapters: [adapter] });
    const app = createApp({
      logger: false,
      aiService,
      scoutService: new ScoutService(aiService),
    });

    const genRes = await app.inject({
      method: 'POST',
      url: '/api/copilot/generate',
      payload: { waypoint: sampleWaypoint },
    });
    expect(genRes.statusCode).toBe(503);
    expect(genRes.json().error).toContain('unavailable');

    const titleRes = await app.inject({
      method: 'POST',
      url: '/api/copilot/day-title',
      payload: { dayNumber: 1, stops: [{ name: 'Phoenix' }] },
    });
    expect(titleRes.statusCode).toBe(503);
    expect(titleRes.json().error).toContain('unavailable');

    const chatRes = await app.inject({
      method: 'POST',
      url: '/api/ai/scout/chat',
      payload: {
        scope: { type: 'day', dayNumber: 1 },
        messages: [{ role: 'user', content: 'Audit route' }],
        tripContext: sampleTripContext,
      },
    });
    expect(chatRes.statusCode).toBe(503);
    expect(chatRes.json().error).toContain('unavailable');

    const streamRes = await app.inject({
      method: 'POST',
      url: '/api/ai/scout/chat/stream',
      payload: {
        scope: { type: 'day', dayNumber: 1 },
        messages: [{ role: 'user', content: 'Audit route' }],
        tripContext: sampleTripContext,
      },
    });
    expect(streamRes.statusCode).toBe(503);
    expect(streamRes.headers['content-type']).toContain('application/json');
    expect(streamRes.json().error).toContain('unavailable');
  });
});
