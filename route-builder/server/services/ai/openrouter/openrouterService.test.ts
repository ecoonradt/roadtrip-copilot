import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SSMClient, GetParametersCommand } from '@aws-sdk/client-ssm';
import {
  OpenRouterHarnessAdapter,
  DEFAULT_OPENROUTER_SCOUT_MODEL_ID,
  DEFAULT_OPENROUTER_COPYWRITER_MODEL_ID,
  DEFAULT_ENABLED_OPENROUTER_MODEL_IDS,
  OpenRouterUnavailableError,
} from './openrouterService.js';
import {
  normalizeOpenRouterModels,
  type OpenRouterRawModel,
} from './openrouterCatalog.js';
import { InvalidModelError } from '../aiService.js';
import { MalformedAiResponseError } from '../schemaParser.js';
import type { ToolDeclaration } from '../../../types/ai.js';
import type { ScoutStreamEvent } from '../../../types/scout.js';
import type { AiUsageEvent } from '../../../types/spend.js';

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

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const SAMPLE_RAW_MODELS: OpenRouterRawModel[] = [
  {
    id: '~google/gemini-hydrogen-latest',
    name: 'Google: Gemini Hydrogen Latest',
    description: 'High-efficiency frontier multimodal model',
    context_length: 1_048_576,
    architecture: { output_modalities: ['text'] },
    pricing: { prompt: '0.0000015', completion: '0.0000075', input_cache_read: '0.000000075' },
    supported_parameters: ['tools', 'tool_choice', 'response_format'],
  },
  {
    id: '~anthropic/claude-haiku-latest',
    name: 'Anthropic: Claude Haiku Latest',
    description: 'Fast compact model',
    context_length: 200_000,
    architecture: { output_modalities: ['text'] },
    pricing: { prompt: '0.0000001', completion: '0.0000005', input_cache_read: '0.00000001' },
    supported_parameters: ['tools', 'tool_choice'],
  },
  {
    id: 'google/gemini-4-hydrogen',
    name: 'Google: Gemini 4 Hydrogen',
    description: 'Versioned frontier multimodal model',
    context_length: 1_048_576,
    architecture: { output_modalities: ['text'] },
    pricing: { prompt: '0.0000015', completion: '0.0000075', input_cache_read: '0.000000075' },
    supported_parameters: ['tools', 'tool_choice', 'response_format'],
  },
  {
    id: 'anthropic/claude-sonnet-5.5',
    name: 'Anthropic: Claude Sonnet 5.5',
    description: 'Deep reasoning model',
    context_length: 200_000,
    architecture: { output_modalities: ['text'] },
    pricing: { prompt: '0.000002', completion: '0.00001' },
    supported_parameters: ['tools'],
  },
  {
    id: 'openai/gpt-6.2-sol',
    name: 'OpenAI: GPT-6.2 Sol',
    description: 'Balanced OpenAI reasoning model',
    context_length: 1_050_000,
    architecture: { output_modalities: ['text'] },
    pricing: { prompt: '0.000002', completion: '0.00001' },
    supported_parameters: ['tools'],
  },
  {
    id: 'openai/gpt-6.2-sol:batch',
    name: 'OpenAI: GPT-6.2 Sol (Batch)',
    architecture: { output_modalities: ['text'] },
    pricing: { prompt: '0.000001', completion: '0.000005' },
    supported_parameters: ['tools'],
  },
  {
    id: 'x-ai/grok-4.7',
    name: 'xAI: Grok 4.7',
    context_length: 256_000,
    architecture: { output_modalities: ['text'] },
    pricing: { prompt: '0.000002', completion: '0.000006' },
    supported_parameters: ['tools'],
  },
  {
    id: 'deepseek/deepseek-v4.1-flash',
    name: 'DeepSeek: DeepSeek V4.1 Flash',
    context_length: 128_000,
    architecture: { output_modalities: ['text'] },
    pricing: { prompt: '0.0000003', completion: '0.0000012' },
    supported_parameters: ['tools'],
  },
  {
    id: 'moonshotai/kimi-k3.1-pro',
    name: 'MoonshotAI: Kimi K3.1 Pro',
    context_length: 1_000_000,
    architecture: { output_modalities: ['text'] },
    pricing: { prompt: '0.00000024', completion: '0.00000815' },
    supported_parameters: ['tools'],
  },
  {
    id: 'meta-llama/llama-4-text-only',
    name: 'Llama 4 Text Only',
    context_length: 128_000,
    architecture: { output_modalities: ['text'] },
    pricing: { prompt: '0.0000002', completion: '0.0000004' },
    supported_parameters: ['temperature'],
  },
  {
    id: 'openrouter/auto',
    name: 'Auto Router',
    architecture: { output_modalities: ['text'] },
    pricing: { prompt: '-1', completion: '-1' },
    supported_parameters: ['tools'],
  },
  {
    id: 'black-forest-labs/flux-pro',
    name: 'Flux Pro',
    architecture: { output_modalities: ['image'] },
    pricing: { prompt: '0', completion: '0' },
  },
];

describe('OpenRouterHarnessAdapter', () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY_SSM_PARAM;
    delete process.env.OPENROUTER_SCOUT_MODEL_ID;
    delete process.env.OPENROUTER_COPYWRITER_MODEL_ID;
    delete process.env.OPENROUTER_EXCLUDED_MODEL_IDS;
    delete process.env.PUBLIC_BASE_URL;
  });

  afterEach(() => {
    process.env = { ...origEnv };
    vi.restoreAllMocks();
  });

  describe('API Key Resolution & Availability', () => {
    it('prefers override > constructor option > env var > SSM Parameter Store', async () => {
      const ssmSend = vi.fn().mockResolvedValue({
        Parameters: [{ Name: '/roadtrip-copilot/openrouter-api-key', Value: 'sk-or-v1-from-ssm' }],
      });
      const mockSsm = { send: ssmSend } as unknown as SSMClient;

      const adapter = new OpenRouterHarnessAdapter({ ssmClient: mockSsm });
      expect(await adapter.resolveApiKey()).toBe('sk-or-v1-from-ssm');
      expect(ssmSend).toHaveBeenCalledTimes(1);
      expect(ssmSend.mock.calls[0][0]).toBeInstanceOf(GetParametersCommand);

      // Cached SSM value avoids repeat calls
      expect(await adapter.resolveApiKey()).toBe('sk-or-v1-from-ssm');
      expect(ssmSend).toHaveBeenCalledTimes(1);

      process.env.OPENROUTER_API_KEY = 'sk-or-v1-from-env';
      expect(await adapter.resolveApiKey()).toBe('sk-or-v1-from-env');
      expect(await adapter.resolveApiKey('sk-or-v1-override')).toBe('sk-or-v1-override');
    });

    it('returns false from isAvailable when key is missing from env and SSM', async () => {
      const mockSsm = {
        send: vi.fn().mockResolvedValue({ Parameters: [] }),
      } as unknown as SSMClient;
      const adapter = new OpenRouterHarnessAdapter({ ssmClient: mockSsm });
      expect(await adapter.isAvailable()).toBe(false);
    });

    it('isolates shared in-flight SSM loads from one caller AbortSignal', async () => {
      let resolveSsm!: (value: unknown) => void;
      const ssmPromise = new Promise((resolve) => {
        resolveSsm = resolve;
      });
      const mockSsm = {
        send: vi.fn().mockReturnValue(ssmPromise),
      } as unknown as SSMClient;

      const adapter = new OpenRouterHarnessAdapter({ ssmClient: mockSsm });
      const ac1 = new AbortController();
      const ac2 = new AbortController();

      const p1 = adapter.resolveApiKey(undefined, ac1.signal);
      const p2 = adapter.resolveApiKey(undefined, ac2.signal);
      await Promise.resolve();
      ac1.abort();

      await expect(p1).rejects.toThrow('Request aborted');
      resolveSsm({
        Parameters: [{ Name: '/roadtrip-copilot/openrouter-api-key', Value: 'sk-or-v1-shared' }],
      });
      await expect(p2).resolves.toBe('sk-or-v1-shared');
    });
  });

  describe('Catalog Discovery, Filtering, Pricing & Validation', () => {
    it('normalizes OpenRouter catalog entries, excludes batch/image/negative-price models, and annotates tiers', () => {
      const models = normalizeOpenRouterModels(
        SAMPLE_RAW_MODELS,
        new Set(['moonshotai/kimi-k3.1-pro'])
      );
      const ids = models.map((m) => m.id);
      expect(ids).not.toContain('openai/gpt-6.2-sol:batch');
      expect(ids).not.toContain('openrouter/auto');
      expect(ids).not.toContain('black-forest-labs/flux-pro');
      expect(ids).not.toContain('moonshotai/kimi-k3.1-pro');

      const hydrogen = models.find((m) => m.id === '~google/gemini-hydrogen-latest');
      expect(hydrogen).toMatchObject({
        name: 'Gemini Hydrogen Latest',
        provider: 'Google',
        role: 'both',
        supportsTools: true,
        contextLength: 1_048_576,
        recommended: true,
        recommendedRank: 1,
        recommendedBadge: 'Best Overall',
        pricing: {
          inputPerMillionUsd: 1.5,
          outputPerMillionUsd: 7.5,
          cacheReadPerMillionUsd: 0.075,
        },
      });

      const llama = models.find((m) => m.id === 'meta-llama/llama-4-text-only');
      expect(llama).toMatchObject({
        provider: 'Meta',
        role: 'copywriter',
        supportsTools: false,
      });

      const collapsedLatest = normalizeOpenRouterModels([
        {
          id: '~anthropic/claude-sonnet-latest',
          name: 'Anthropic: Claude Sonnet Latest',
          architecture: { output_modalities: ['text'] },
          pricing: { prompt: '0.000003', completion: '0.000015' },
          supported_parameters: ['tools'],
        },
        {
          id: 'x-ai/grok-4.7',
          name: 'SpaceXSI: Grok 4.7',
          architecture: { output_modalities: ['text'] },
          pricing: { prompt: '0.000002', completion: '0.000006' },
          supported_parameters: ['tools'],
        },
      ]);
      expect(collapsedLatest[0]).toMatchObject({
        provider: 'Anthropic',
        name: 'Claude Sonnet Latest',
        recommended: true,
        recommendedBadge: 'Deep Planning',
      });
      expect(collapsedLatest[1]).toMatchObject({
        provider: 'xAI',
        name: 'Grok 4.7',
      });
    });

    it('caches GET /api/v1/models and validates model role eligibility', async () => {
      const fetchMock = vi.fn().mockResolvedValue(makeJsonResponse({ data: SAMPLE_RAW_MODELS }));
      const adapter = new OpenRouterHarnessAdapter({
        apiKey: 'sk-or-v1-test',
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      const models = await adapter.getAvailableModels();
      expect(models.length).toBe(9);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const catalog = adapter.getModelCatalog();
      expect(catalog.defaultScoutModelId).toBe(DEFAULT_OPENROUTER_SCOUT_MODEL_ID);
      expect(catalog.defaultCopywriterModelId).toBe(DEFAULT_OPENROUTER_COPYWRITER_MODEL_ID);
      expect(catalog.defaultEnabledModelIds).toEqual(
        DEFAULT_ENABLED_OPENROUTER_MODEL_IDS.filter((id) =>
          models.some((m) => m.id === id)
        )
      );

      await expect(adapter.validateModelId('google/gemini-4-hydrogen', 'scout')).resolves.toBe(
        'google/gemini-4-hydrogen'
      );
      await expect(adapter.validateModelId('meta-llama/llama-4-text-only', 'copywriter')).resolves.toBe(
        'meta-llama/llama-4-text-only'
      );
      await expect(adapter.validateModelId('meta-llama/llama-4-text-only', 'scout')).rejects.toThrow(
        InvalidModelError
      );
      await expect(adapter.validateModelId('unknown/model')).rejects.toThrow(InvalidModelError);
    });

    it('throws OpenRouterUnavailableError (503) when catalog fetch fails', async () => {
      const fetchMock = vi.fn().mockResolvedValue(new Response('Down', { status: 502 }));
      const adapter = new OpenRouterHarnessAdapter({
        apiKey: 'sk-or-v1-test',
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      await expect(adapter.getAvailableModels()).rejects.toBeInstanceOf(OpenRouterUnavailableError);
    });
  });

  describe('Non-Streaming Generation & Usage Accounting', () => {
    it('calls OpenRouter chat/completions, sanitizes response, and emits exact nanodollar usage', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        makeJsonResponse({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: '<thinking>internal notes</thinking>{"title":"Bell Rock","message":"Vista ahead","speech":"Approaching Bell Rock ahead.","recommended_trigger_radius_miles":2.0}',
              },
            },
          ],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 45,
            prompt_tokens_details: { cached_tokens: 20 },
            cost: 1.23e-7,
          },
        })
      );

      const events: AiUsageEvent[] = [];
      const adapter = new OpenRouterHarnessAdapter({
        apiKey: 'sk-or-v1-test',
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      const out = await adapter.generate('Write alert JSON', {
        modelId: '~anthropic/claude-haiku-latest',
        onUsage: (evt) => {
          events.push(evt);
        },
      });

      expect(out).toBe(
        '{"title":"Bell Rock","message":"Vista ahead","speech":"Approaching Bell Rock ahead.","recommended_trigger_radius_miles":2.0}'
      );
      expect(events).toEqual([
        {
          providerId: 'openrouter',
          modelId: '~anthropic/claude-haiku-latest',
          inputTokens: 120,
          outputTokens: 45,
          cacheReadInputTokens: 20,
          cacheWriteInputTokens: 0,
          costNanos: 123,
          usageComplete: true,
        },
      ]);
    });

    it('surfaces finish_reason length and HTTP errors loudly while isolating onUsage errors', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          makeJsonResponse({
            choices: [{ finish_reason: 'length', message: { content: 'partial' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.0001 },
          })
        )
        .mockResolvedValueOnce(
          makeJsonResponse({ error: { message: 'Rate limited' } }, 429)
        );

      const events: AiUsageEvent[] = [];
      const adapter = new OpenRouterHarnessAdapter({
        apiKey: 'sk-or-v1-test',
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      await expect(
        adapter.generate('Prompt', {
          onUsage: async (evt) => {
            events.push(evt);
            throw new Error('Ledger write error must not mask error');
          },
        })
      ).rejects.toBeInstanceOf(MalformedAiResponseError);

      await expect(
        adapter.generate('Prompt', {
          onUsage: (evt) => {
            events.push(evt);
          },
        })
      ).rejects.toBeInstanceOf(OpenRouterUnavailableError);

      expect(events).toHaveLength(2);
      expect(events[0].usageComplete).toBe(true);
      expect(events[1]).toMatchObject({ usageComplete: false, costNanos: 0 });
    });
  });

  describe('Streaming Tool Loop (generateStreamWithTools)', () => {
    const tools: ToolDeclaration[] = [
      {
        name: 'resolve_and_standardize_place',
        description: 'Verify physical stop',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
      },
      {
        name: 'propose_waypoint_actions',
        description: 'Propose cards',
        inputSchema: { type: 'object', properties: { actions: { type: 'array' } } },
      },
    ];

    it('handles split SSE chunks, reasoning, thinking tags, parallel tool calls, and exact per-iteration usage', async () => {
      const iter1Sse = [
        ': OPENROUTER PROCESSING\n\n',
        'data: {"choices":[{"delta":{"reasoning":"Evaluating highway corridor"}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"resolve_and_standardize_place","arguments":"{\\"que"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ry\\":\\"Sedona Cafe\\"}"}}]}',
        '}]}\n\n',
        'data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":200,"completion_tokens":30,"cost":0.0012}}\n\n',
        'data: [DONE]\n\n',
      ];

      const iter2Sse = [
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_2","function":{"name":"propose_waypoint_actions","arguments":"{\\"actions\\":[{\\"action\\":\\"add_waypoint\\"}]}"}}]}}]}\n\n',
        'data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":350,"completion_tokens":40,"cost":0.0015}}\n\n',
        'data: [DONE]\n\n',
      ];

      const iter3Sse = [
        'data: {"choices":[{"delta":{"content":"<thin"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"k>secret</think>Recommended lunch at Sedona Cafe."}}]}\n\n',
        'data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":400,"completion_tokens":25,"cost":0.0008}}\n\n',
        'data: [DONE]\n\n',
      ];

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(makeSseResponse(iter1Sse))
        .mockResolvedValueOnce(makeSseResponse(iter2Sse))
        .mockResolvedValueOnce(makeSseResponse(iter3Sse));

      const dispatcher = vi.fn().mockImplementation(async (name: string) => {
        if (name === 'resolve_and_standardize_place') {
          return { best_match: { place_name: 'Sedona Cafe', google_place_id: 'ChIJ123' } };
        }
        return { status: 'submitted' };
      });

      const events: ScoutStreamEvent[] = [];
      const usageEvents: AiUsageEvent[] = [];
      const adapter = new OpenRouterHarnessAdapter({
        apiKey: 'sk-or-v1-test',
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      const result = await adapter.generateStreamWithTools(
        'Find lunch in Sedona',
        tools,
        dispatcher,
        (evt) => events.push(evt),
        {
          modelId: 'google/gemini-4-hydrogen',
          systemPrompt: 'Domain system prompt',
          onUsage: (u) => {
            usageEvents.push(u);
          },
        }
      );

      expect(result).toEqual({
        text: 'Recommended lunch at Sedona Cafe.',
        inputTokens: 950,
        outputTokens: 95,
      });
      expect(dispatcher).toHaveBeenCalledTimes(2);
      expect(usageEvents.map((u) => u.costNanos)).toEqual([1_200_000, 1_500_000, 800_000]);
      expect(usageEvents.every((u) => u.usageComplete)).toBe(true);

      expect(events.some((e) => e.event === 'thought')).toBe(true);
      expect(
        events
          .filter((e) => e.event === 'delta')
          .map((e) => (e.data as { text: string }).text)
          .join('')
      ).toBe('Recommended lunch at Sedona Cafe.');
      expect(events.some((e) => e.event === 'activity' && e.data.state === 'done')).toBe(true);
    });

    it('emits usageComplete: false when stream aborts before final usage arrives', async () => {
      const controller = new AbortController();
      let pulls = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          pulls += 1;
          if (pulls === 1) {
            ctrl.enqueue(
              new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Partial"}}]}\n\n')
            );
            return;
          }
          controller.abort();
        },
      });
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      );

      const usageEvents: AiUsageEvent[] = [];
      const adapter = new OpenRouterHarnessAdapter({
        apiKey: 'sk-or-v1-test',
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      await expect(
        adapter.generateStreamWithTools(
          'Hello',
          tools,
          vi.fn(),
          () => {},
          {
            abortSignal: controller.signal,
            onUsage: (u) => {
              usageEvents.push(u);
            },
          }
        )
      ).rejects.toThrow('Request aborted');

      expect(usageEvents).toEqual([
        {
          providerId: 'openrouter',
          modelId: DEFAULT_OPENROUTER_SCOUT_MODEL_ID,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadInputTokens: 0,
          cacheWriteInputTokens: 0,
          costNanos: 0,
          usageComplete: false,
        },
      ]);
    });

    it('cancels reader on mid-stream abort and strips orphaned </think> tags from deltas', async () => {
      const controller = new AbortController();
      const cancelSpy = vi.fn().mockResolvedValue(undefined);
      let pulls = 0;
      const abortedStream = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          pulls += 1;
          if (pulls === 1) {
            ctrl.enqueue(
              new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n')
            );
            return;
          }
          controller.abort();
        },
        cancel: cancelSpy,
      });

      const adapterAbort = new OpenRouterHarnessAdapter({
        apiKey: 'sk-or-v1-test',
        fetchImpl: vi.fn().mockResolvedValue(
          new Response(abortedStream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
        ) as unknown as typeof fetch,
      });

      await expect(
        adapterAbort.generateStreamWithTools('Hello', tools, vi.fn(), () => {}, {
          abortSignal: controller.signal,
        })
      ).rejects.toThrow('Request aborted');
      expect(cancelSpy).toHaveBeenCalled();

      const events: ScoutStreamEvent[] = [];
      const adapterThink = new OpenRouterHarnessAdapter({
        apiKey: 'sk-or-v1-test',
        fetchImpl: vi.fn().mockResolvedValue(
          makeSseResponse([
            'data: {"choices":[{"delta":{"content":"Reasoning step</think>Hello driver!"}}]}\n\n',
            'data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\n',
            'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"cost":0}}\n\n',
            'data: [DONE]\n\n',
          ])
        ) as unknown as typeof fetch,
      });

      const usageList: AiUsageEvent[] = [];
      const res = await adapterThink.generateStreamWithTools(
        'Hello',
        tools,
        vi.fn(),
        (evt) => events.push(evt),
        {
          onUsage: (u) => {
            usageList.push(u);
          },
        }
      );

      const streamedText = events
        .filter((e) => e.event === 'delta')
        .map((e) => (e.data as { text: string }).text)
        .join('');
      expect(streamedText).not.toContain('</think>');
      expect(streamedText).toContain('Reasoning stepHello driver!');
      expect(res.text).toBe('Reasoning stepHello driver!');
      expect(usageList).toEqual([
        expect.objectContaining({
          usageComplete: true,
          costNanos: 0,
        }),
      ]);
    });
  });

  describe('error classification, SSM redaction, pricing & catalog defaults', () => {
    it('excludes models with empty or whitespace pricing instead of treating them as free ($0)', () => {
      const normalized = normalizeOpenRouterModels([
        {
          id: 'test/empty-pricing',
          name: 'Empty Pricing',
          architecture: { output_modalities: ['text'] },
          pricing: { prompt: '', completion: '   ' },
          supported_parameters: ['tools'],
        },
        {
          id: 'test/real-free',
          name: 'Real Free',
          architecture: { output_modalities: ['text'] },
          pricing: { prompt: '0', completion: '0' },
          supported_parameters: ['tools'],
        },
      ]);

      expect(normalized.map((m) => m.id)).toEqual(['test/real-free']);
      expect(normalized[0].pricing).toEqual({ inputPerMillionUsd: 0, outputPerMillionUsd: 0 });
    });

    it('wraps SSM SDK errors in OpenRouterUnavailableError (503) and redacts ARNs/paths', async () => {
      const sendMock = vi.fn().mockRejectedValue(
        new Error(
          'AccessDeniedException: User arn:aws:sts::123456789012:assumed-role/FnRole is not authorized for /roadtrip-copilot/openrouter-api-key'
        )
      );
      const adapter = new OpenRouterHarnessAdapter({
        ssmClient: { send: sendMock } as unknown as SSMClient,
        apiKeySsmParam: '/roadtrip-copilot/openrouter-api-key',
      });

      let caught: unknown;
      try {
        await adapter.resolveApiKey();
      } catch (err: unknown) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(OpenRouterUnavailableError);
      expect((caught as { statusCode?: number }).statusCode).toBe(503);
      expect((caught as Error).message).toContain('[redacted-arn]');
      expect((caught as Error).message).toContain('[redacted-ssm-parameter]');
      expect((caught as Error).message).not.toContain('123456789012');
    });

    it('maps upstream 401/402/403 to 503 and malformed JSON 200 to 502 with usageComplete: false', async () => {
      for (const status of [401, 402, 403]) {
        const adapter = new OpenRouterHarnessAdapter({
          apiKey: 'sk-or-v1-test',
          fetchImpl: vi.fn().mockResolvedValue(
            new Response('Invalid credentials or credits', { status })
          ) as unknown as typeof fetch,
        });
        await expect(adapter.generate('Prompt')).rejects.toBeInstanceOf(OpenRouterUnavailableError);
      }

      const usageEvents: AiUsageEvent[] = [];
      const badJsonAdapter = new OpenRouterHarnessAdapter({
        apiKey: 'sk-or-v1-test',
        fetchImpl: vi.fn().mockResolvedValue(
          new Response('<html>502 Bad Gateway</html>', { status: 200 })
        ) as unknown as typeof fetch,
      });

      await expect(
        badJsonAdapter.generate('Prompt', {
          onUsage: (u) => {
            usageEvents.push(u);
          },
        })
      ).rejects.toBeInstanceOf(MalformedAiResponseError);
      expect(usageEvents).toEqual([
        expect.objectContaining({
          usageComplete: false,
          costNanos: 0,
        }),
      ]);
    });

    it('emits usageComplete: false when final usage object omits cost', async () => {
      const usageEvents: AiUsageEvent[] = [];
      const adapter = new OpenRouterHarnessAdapter({
        apiKey: 'sk-or-v1-test',
        fetchImpl: vi.fn().mockResolvedValue(
          makeJsonResponse({
            choices: [{ finish_reason: 'stop', message: { content: 'OK' } }],
            usage: { prompt_tokens: 25, completion_tokens: 5 },
          })
        ) as unknown as typeof fetch,
      });

      const out = await adapter.generate('Prompt', {
        onUsage: (u) => {
          usageEvents.push(u);
        },
      });
      expect(out).toBe('OK');
      expect(usageEvents).toEqual([
        expect.objectContaining({
          usageComplete: false,
          costNanos: 0,
          inputTokens: 0,
          outputTokens: 0,
        }),
      ]);
    });

    it('caps fallback defaultEnabledModelIds at 12 and selects eligible discovered defaults when curated IDs are absent', () => {
      const syntheticModels = Array.from({ length: 20 }, (_, i) => ({
        id: `vendor/model-${i}`,
        name: `Model ${i}`,
        provider: 'Vendor',
        description: `Synthetic model ${i}`,
        role: i === 0 ? ('copywriter' as const) : ('both' as const),
        supportsTools: i !== 0,
      }));
      const adapter = new OpenRouterHarnessAdapter({
        apiKey: 'sk-or-v1-test',
        availableModels: syntheticModels,
      });

      const catalog = adapter.getModelCatalog();
      expect(catalog.defaultEnabledModelIds).toHaveLength(12);
      expect(catalog.defaultCopywriterModelId).toBe('vendor/model-0');
      expect(catalog.defaultScoutModelId).toBe('vendor/model-1');
    });

    it('isolates pathological usage.cost (>= 1e21) without failing the completion', async () => {
      const usageEvents: AiUsageEvent[] = [];
      const adapter = new OpenRouterHarnessAdapter({
        apiKey: 'sk-or-v1-test',
        fetchImpl: vi.fn().mockResolvedValue(
          makeJsonResponse({
            choices: [{ finish_reason: 'stop', message: { content: 'Valid output' } }],
            usage: { prompt_tokens: 15, completion_tokens: 8, cost: 1e21 },
          })
        ) as unknown as typeof fetch,
      });

      const out = await adapter.generate('Prompt', {
        onUsage: (u) => {
          usageEvents.push(u);
        },
      });
      expect(out).toBe('Valid output');
      expect(usageEvents).toEqual([
        expect.objectContaining({
          usageComplete: false,
          costNanos: 0,
        }),
      ]);
    });

    it('handles repeated tool function.name across SSE chunks, malformed tool JSON args, and mid-stream errors', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          makeSseResponse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_1","function":{"name":"lookup","arguments":"{\\"q\\":\\"ca"}}]}}]}\n\n',
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"lookup","arguments":"fe\\"}"}}]}}]}\n\n',
            'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"tc_bad","function":{"name":"lookup","arguments":"{not-json"}}]}}]}\n\n',
            'data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}\n\n',
            'data: {"choices":[],"usage":{"prompt_tokens":30,"completion_tokens":10,"cost":0.0001}}\n\n',
            'data: [DONE]\n\n',
          ])
        )
        .mockResolvedValueOnce(
          makeSseResponse([
            'data: {"choices":[{"delta":{"content":"Recovered after tool feedback."}}]}\n\n',
            'data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\n',
            'data: {"choices":[],"usage":{"prompt_tokens":40,"completion_tokens":8,"cost":0.0001}}\n\n',
            'data: [DONE]\n\n',
          ])
        );

      const dispatcher = vi.fn().mockResolvedValue({ ok: true });
      const adapter = new OpenRouterHarnessAdapter({
        apiKey: 'sk-or-v1-test',
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      const res = await adapter.generateStreamWithTools(
        'Test',
        [{ name: 'lookup', description: 'Lookup', inputSchema: { type: 'object', properties: {} } }],
        dispatcher,
        () => {}
      );
      expect(res.text).toBe('Recovered after tool feedback.');
      expect(dispatcher).toHaveBeenCalledTimes(1);
      expect(dispatcher).toHaveBeenCalledWith('lookup', { q: 'cafe' });

      // Mid-stream parsed error cancels reader and rejects
      const cancelSpy = vi.fn().mockResolvedValue(undefined);
      const errStream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode('data: {"error":{"message":"Provider overloaded"}}\n\n'));
        },
        cancel: cancelSpy,
      });
      const errAdapter = new OpenRouterHarnessAdapter({
        apiKey: 'sk-or-v1-test',
        fetchImpl: vi.fn().mockResolvedValue(
          new Response(errStream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
        ) as unknown as typeof fetch,
      });

      await expect(
        errAdapter.generateStreamWithTools('Test', [], vi.fn(), () => {})
      ).rejects.toThrow('Provider overloaded');
      expect(cancelSpy).toHaveBeenCalled();
    });
  });
});
