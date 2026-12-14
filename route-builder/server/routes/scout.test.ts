import { describe, it, expect, vi } from 'vitest';
import http from 'node:http';
import type { Socket } from 'node:net';
import { once } from 'node:events';
import type { FastifyInstance } from 'fastify';
import { createApp } from '../app.js';
import {
  AiService,
  InvalidModelError,
  type AiHarnessAdapter,
} from '../services/ai/aiService.js';
import { ScoutService } from '../services/scout/scoutService.js';
import {
  createEmptyUserSpendLedger,
  type ISpendLedgerService,
} from '../services/spendLedgerService.js';
import type { ScoutChatResponse, ScoutTripContext } from '../types/scout.js';
import type { SpendTurnRecord, TurnSpendSnapshot } from '../types/spend.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Flushes pending microtasks and the next check phase without sleeping. */
async function flushEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

const tripContext: ScoutTripContext = {
  tripName: 'Disconnect Regression Trip',
  waypoints: [],
};

const chatPayload = {
  scope: { type: 'day', dayNumber: 1 },
  messages: [{ role: 'user', content: 'Audit this leg' }],
  tripContext,
};

const successResponse: ScoutChatResponse = {
  reply: 'The leg is well paced.',
  suggestions: [],
  sessionId: 'test-session',
  engine: 'openrouter',
  modelId: 'test-scout-model',
};

function createTestAdapter(): AiHarnessAdapter {
  return {
    id: 'openrouter',
    name: 'Test Provider',
    isAvailable: async () => true,
    generate: async () => 'unused',
    validateModelId: async (modelId: string) => modelId,
    getAvailableModels: async () => [],
    getModelCatalog: () => ({
      models: [],
      defaultScoutModelId: 'test-scout-model',
      defaultCopywriterModelId: 'test-copywriter-model',
    }),
    decorateScoutPrompt: (prompt: string) => prompt,
    sanitizeResponse: (text: string) => text,
  };
}

interface ScoutFixture {
  app: FastifyInstance;
  port: number;
  sends: number[];
  scout: ScoutService;
  sockets: Socket[];
}

async function createFixture(options?: {
  spendLedgerService?: ISpendLedgerService;
}): Promise<ScoutFixture> {
  const scout = new ScoutService(new AiService({ adapters: [createTestAdapter()] }));
  const app = createApp({
    logger: false,
    scoutService: scout,
    ...(options?.spendLedgerService ? { spendLedgerService: options.spendLedgerService } : {}),
  });
  const sends: number[] = [];
  const sockets: Socket[] = [];

  app.addHook('onSend', async (_request, reply, payload) => {
    sends.push(reply.statusCode);
    return payload;
  });
  app.server.on('connection', (socket: Socket) => {
    sockets.push(socket);
  });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { app, port, sends, scout, sockets };
}

async function teardownFixture(fixture: ScoutFixture): Promise<void> {
  for (const socket of fixture.sockets) {
    if (!socket.destroyed) socket.destroy();
  }
  await fixture.app.close();
}

function startChatRequest(port: number): http.ClientRequest {
  const request = http.request({
    host: '127.0.0.1',
    port,
    path: '/api/ai/scout/chat',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
  });
  // A deliberate client abort is expected to surface as a socket error.
  request.on('error', () => undefined);
  request.end(JSON.stringify(chatPayload));
  return request;
}

interface ServerSocketSnapshot {
  socket: Socket;
  baselineCloseListeners: number;
}

function nextServerSocket(app: FastifyInstance): Promise<ServerSocketSnapshot> {
  return new Promise<ServerSocketSnapshot>((resolve) => {
    app.server.once('connection', (socket: Socket) => {
      resolve({ socket, baselineCloseListeners: socket.listenerCount('close') });
    });
  });
}

async function destroyServerSocket(socket: Socket): Promise<void> {
  if (socket.destroyed) return;
  const closed = once(socket, 'close');
  socket.destroy();
  await closed;
}

describe('POST /api/ai/scout/chat connection lifecycle', () => {
  it('does not dispatch generation when the client disconnects during deferred model resolution', async () => {
    const fixture = await createFixture();
    const enteredResolve = createDeferred<void>();
    const resolveModel = createDeferred<string>();
    const chatSpy = vi.spyOn(fixture.scout, 'chat');

    vi.spyOn(fixture.scout, 'resolveModelId').mockImplementation(async () => {
      enteredResolve.resolve();
      return resolveModel.promise;
    });

    const socketPromise = nextServerSocket(fixture.app);

    try {
      const request = startChatRequest(fixture.port);
      await enteredResolve.promise;

      const { socket } = await socketPromise;
      const socketClosed = once(socket, 'close');
      request.destroy();
      await socketClosed;

      resolveModel.resolve('test-scout-model');
      await flushEventLoop();

      expect(chatSpy).not.toHaveBeenCalled();
      expect(fixture.sends).toEqual([]);
    } finally {
      await teardownFixture(fixture);
    }
  });

  it('does not send an error when model validation rejects after the client disconnects', async () => {
    const fixture = await createFixture();
    const enteredResolve = createDeferred<void>();
    const resolveModel = createDeferred<string>();
    const chatSpy = vi.spyOn(fixture.scout, 'chat');

    vi.spyOn(fixture.scout, 'resolveModelId').mockImplementation(async () => {
      enteredResolve.resolve();
      return resolveModel.promise;
    });

    const socketPromise = nextServerSocket(fixture.app);

    try {
      const request = startChatRequest(fixture.port);
      await enteredResolve.promise;

      const { socket } = await socketPromise;
      const socketClosed = once(socket, 'close');
      request.destroy();
      await socketClosed;

      resolveModel.reject(new InvalidModelError('Model "missing-model" is not available'));
      await flushEventLoop();

      expect(chatSpy).not.toHaveBeenCalled();
      expect(fixture.sends).toEqual([]);
      expect(fixture.app.server.listening).toBe(true);
    } finally {
      await teardownFixture(fixture);
    }
  });

  it('returns HTTP 200 on a connected request and detaches close listeners afterwards', async () => {
    const fixture = await createFixture();
    let capturedSignal: AbortSignal | undefined;

    vi.spyOn(fixture.scout, 'resolveModelId').mockResolvedValue('test-scout-model');
    const chatSpy = vi.spyOn(fixture.scout, 'chat').mockImplementation(async (_request, options) => {
      capturedSignal = options?.abortSignal;
      return successResponse;
    });

    const socketPromise = nextServerSocket(fixture.app);

    try {
      const response = await fetch(`http://127.0.0.1:${fixture.port}/api/ai/scout/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(chatPayload),
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        reply: successResponse.reply,
        engine: 'openrouter',
        modelId: 'test-scout-model',
      });
      expect(chatSpy).toHaveBeenCalledTimes(1);
      expect(capturedSignal?.aborted).toBe(false);
      expect(fixture.sends).toEqual([200]);

      await destroyServerSocket((await socketPromise).socket);
      expect(capturedSignal?.aborted).toBe(false);
    } finally {
      await teardownFixture(fixture);
    }
  });

  it('returns HTTP 400 for an invalid model on a connected request and detaches close listeners', async () => {
    const fixture = await createFixture();
    const chatSpy = vi.spyOn(fixture.scout, 'chat');
    vi.spyOn(fixture.scout, 'resolveModelId').mockRejectedValue(
      new InvalidModelError('Model "not-offered" is not available from this provider')
    );

    const socketPromise = nextServerSocket(fixture.app);

    try {
      const response = await fetch(`http://127.0.0.1:${fixture.port}/api/ai/scout/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(chatPayload),
      });

      expect(response.status).toBe(400);
      const body: { error?: string } = await response.json();
      expect(body.error).toContain('not available');
      expect(chatSpy).not.toHaveBeenCalled();
      expect(fixture.sends).toEqual([400]);

      const { socket, baselineCloseListeners } = await socketPromise;
      expect(socket.listenerCount('close')).toBe(baselineCloseListeners);
      await destroyServerSocket(socket);
    } finally {
      await teardownFixture(fixture);
    }
  });

  it('aborts the generation signal and sends nothing when the client disconnects during chat', async () => {
    const fixture = await createFixture();
    const enteredChat = createDeferred<void>();
    const chatResult = createDeferred<ScoutChatResponse>();
    let capturedSignal: AbortSignal | undefined;

    vi.spyOn(fixture.scout, 'resolveModelId').mockResolvedValue('test-scout-model');
    vi.spyOn(fixture.scout, 'chat').mockImplementation(async (_request, options) => {
      capturedSignal = options?.abortSignal;
      enteredChat.resolve();
      return chatResult.promise;
    });

    const socketPromise = nextServerSocket(fixture.app);

    try {
      startChatRequest(fixture.port);
      await enteredChat.promise;
      expect(capturedSignal?.aborted).toBe(false);

      const socket = (await socketPromise).socket;
      const socketClosed = once(socket, 'close');
      socket.destroy();
      await socketClosed;

      expect(capturedSignal?.aborted).toBe(true);

      chatResult.resolve(successResponse);
      await flushEventLoop();

      expect(fixture.sends).toEqual([]);
    } finally {
      await teardownFixture(fixture);
    }
  });
});

interface ParsedSseEvent {
  event: string;
  data: Record<string, unknown>;
}

function parseSseFrames(raw: string): ParsedSseEvent[] {
  const frames = raw.split('\n\n');
  const events: ParsedSseEvent[] = [];
  for (const frame of frames) {
    const trimmed = frame.trim();
    if (!trimmed) continue;
    let eventName = '';
    let dataLine = '';
    for (const line of trimmed.split('\n')) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        eventName = line.slice('event:'.length).trim();
      } else if (line.startsWith('data:')) {
        dataLine = line.slice('data:'.length).trim();
      }
    }
    if (eventName && dataLine) {
      events.push({
        event: eventName,
        data: JSON.parse(dataLine) as Record<string, unknown>,
      });
    }
  }
  return events;
}

describe('POST /api/ai/scout/chat & /stream turnSpend enrichment', () => {
  const postScout = (port: number, path: '/api/ai/scout/chat' | '/api/ai/scout/chat/stream') =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chatPayload),
    });

  it('includes buffered turnSpend on POST /api/ai/scout/chat JSON responses', async () => {
    const fixture = await createFixture();
    vi.spyOn(fixture.scout, 'resolveModelId').mockResolvedValue('test-scout-model');
    vi.spyOn(fixture.scout, 'chat').mockImplementation(async (_request, options) => {
      options?.onUsage?.({
        providerId: 'openrouter',
        modelId: 'test-scout-model',
        inputTokens: 120,
        outputTokens: 45,
        cacheReadInputTokens: 0,
        cacheWriteInputTokens: 0,
        costNanos: 400_000,
        usageComplete: true,
      });
      options?.onToolUsage?.({
        toolName: 'resolve_and_standardize_place',
        provider: 'google_places',
        costNanos: 35_000_000,
      });
      return successResponse;
    });

    try {
      const response = await postScout(fixture.port, '/api/ai/scout/chat');

      expect(response.status).toBe(200);
      const body = (await response.json()) as ScoutChatResponse;
      expect(body.turnSpend).toEqual({
        aiCostNanos: 400_000,
        toolCostNanos: 35_000_000,
        infraCostNanos: 0,
        rawTotalCostNanos: 35_400_000,
        bufferCostNanos: 8_850_000,
        billedTotalCostNanos: 44_250_000,
        billedTotalCostUsd: '0.044250000',
        recoveryFactor: '1.25',
        aiCalls: 1,
        unmeteredAiCalls: 0,
        googlePlacesCalls: 1,
        braveSearchCalls: 0,
        inputTokens: 120,
        outputTokens: 45,
      });
    } finally {
      await teardownFixture(fixture);
    }
  });

  it('includes buffered turnSpend on SSE done events in POST /api/ai/scout/chat/stream', async () => {
    const fixture = await createFixture();
    vi.spyOn(fixture.scout, 'resolveModelId').mockResolvedValue('test-scout-model');
    vi.spyOn(fixture.scout, 'chatStream').mockImplementation(async (_request, onEvent, options) => {
      options?.onUsage?.({
        providerId: 'openrouter',
        modelId: 'test-scout-model',
        inputTokens: 300,
        outputTokens: 90,
        cacheReadInputTokens: 0,
        cacheWriteInputTokens: 0,
        costNanos: 1_000_000,
        usageComplete: true,
      });
      options?.onToolUsage?.({
        toolName: 'search_web',
        provider: 'brave_search',
        costNanos: 5_000_000,
      });
      onEvent({ event: 'delta', data: { text: 'Looking great.' } });
      onEvent({ event: 'done', data: successResponse });
      return successResponse;
    });

    try {
      const response = await postScout(fixture.port, '/api/ai/scout/chat/stream');

      expect(response.status).toBe(200);
      const events = parseSseFrames(await response.text());
      const doneEvent = events.find((e) => e.event === 'done');
      expect(doneEvent).toBeDefined();
      expect(doneEvent?.data.turnSpend).toEqual({
        aiCostNanos: 1_000_000,
        toolCostNanos: 5_000_000,
        infraCostNanos: 0,
        rawTotalCostNanos: 6_000_000,
        bufferCostNanos: 1_500_000,
        billedTotalCostNanos: 7_500_000,
        billedTotalCostUsd: '0.007500000',
        recoveryFactor: '1.25',
        aiCalls: 1,
        unmeteredAiCalls: 0,
        googlePlacesCalls: 0,
        braveSearchCalls: 1,
        inputTokens: 300,
        outputTokens: 90,
      });
    } finally {
      await teardownFixture(fixture);
    }
  });

  it('includes turnSpend on SSE error events whenever turn cost or AI calls occurred', async () => {
    const fixture = await createFixture();
    vi.spyOn(fixture.scout, 'resolveModelId').mockResolvedValue('test-scout-model');

    // Case 1: AI call + paid tool occurred before failure -> turnSpend included on error event
    vi.spyOn(fixture.scout, 'chatStream').mockImplementationOnce(async (_request, _onEvent, options) => {
      options?.onUsage?.({
        providerId: 'openrouter',
        modelId: 'test-scout-model',
        inputTokens: 150,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheWriteInputTokens: 0,
        costNanos: 0,
        usageComplete: false,
      });
      options?.onToolUsage?.({
        toolName: 'search_web',
        provider: 'brave_search',
        costNanos: 5_000_000,
      });
      throw new Error('Upstream provider failed mid-stream');
    });

    try {
      const partialErrRes = await postScout(fixture.port, '/api/ai/scout/chat/stream');
      expect(partialErrRes.status).toBe(200);
      const partialEvents = parseSseFrames(await partialErrRes.text());
      const partialErrEvent = partialEvents.find((e) => e.event === 'error');
      expect(partialErrEvent?.data.error).toBe('Upstream provider failed mid-stream');
      expect(partialErrEvent?.data.turnSpend).toEqual({
        aiCostNanos: 0,
        toolCostNanos: 5_000_000,
        infraCostNanos: 0,
        rawTotalCostNanos: 5_000_000,
        bufferCostNanos: 1_250_000,
        billedTotalCostNanos: 6_250_000,
        billedTotalCostUsd: '0.006250000',
        recoveryFactor: '1.25',
        aiCalls: 1,
        unmeteredAiCalls: 1,
        googlePlacesCalls: 0,
        braveSearchCalls: 1,
        inputTokens: 150,
        outputTokens: 0,
      });

      // Case 2: Immediate failure before any AI/tool call in local mode -> omit zero turnSpend
      vi.spyOn(fixture.scout, 'chatStream').mockRejectedValueOnce(new Error('Failed immediately'));
      const emptyErrRes = await postScout(fixture.port, '/api/ai/scout/chat/stream');
      expect(emptyErrRes.status).toBe(200);
      const emptyEvents = parseSseFrames(await emptyErrRes.text());
      const emptyErrEvent = emptyEvents.find((e) => e.event === 'error');
      expect(emptyErrEvent?.data.error).toBe('Failed immediately');
      expect(emptyErrEvent?.data.turnSpend).toBeUndefined();
    } finally {
      await teardownFixture(fixture);
    }
  });

  it('includes infra turnSpend on cloud SSE errors and omits turnSpend on non-stream JSON errors', async () => {
    const prevBucket = process.env.S3_STORAGE_BUCKET;
    const flushedRecords: SpendTurnRecord[] = [];
    const stubLedger: ISpendLedgerService = {
      getLedger: async (email = 'local-dev@localhost') => createEmptyUserSpendLedger(email),
      recordTurn: async (email, turn) => {
        flushedRecords.push(turn);
        return createEmptyUserSpendLedger(email);
      },
    };

    try {
      // Cloud mode: immediate failure before any AI/tool call still incurs Lambda/CF infra > 0
      process.env.S3_STORAGE_BUCKET = 'test-cloud-spend-bucket';
      const cloudFixture = await createFixture({ spendLedgerService: stubLedger });
      try {
        vi.spyOn(cloudFixture.scout, 'resolveModelId').mockResolvedValue('test-scout-model');
        vi.spyOn(cloudFixture.scout, 'chatStream').mockRejectedValueOnce(
          new Error('Cloud stream failure')
        );

        const sseRes = await postScout(cloudFixture.port, '/api/ai/scout/chat/stream');
        expect(sseRes.status).toBe(200);
        const events = parseSseFrames(await sseRes.text());
        const errEvent = events.find((e) => e.event === 'error');
        expect(errEvent?.data.error).toBe('Cloud stream failure');

        const turnSpend = errEvent?.data.turnSpend as TurnSpendSnapshot | undefined;
        expect(turnSpend).toBeDefined();
        expect(turnSpend?.aiCalls).toBe(0);
        expect(turnSpend?.infraCostNanos).toBeGreaterThan(0);
        expect(turnSpend?.rawTotalCostNanos).toBe(turnSpend?.infraCostNanos);

        // Pre-flush snapshot semantics: flushed record includes post-snapshot duration/egress
        expect(flushedRecords).toHaveLength(1);
        expect(flushedRecords[0]?.status).toBe('error');
        expect(flushedRecords[0]?.infraCostNanos).toBeGreaterThanOrEqual(
          turnSpend?.infraCostNanos ?? 0
        );
      } finally {
        await teardownFixture(cloudFixture);
      }

      // Non-stream JSON /chat error contract: omits turnSpend on error replies
      delete process.env.S3_STORAGE_BUCKET;
      const jsonErrFixture = await createFixture({ spendLedgerService: stubLedger });
      try {
        vi.spyOn(jsonErrFixture.scout, 'resolveModelId').mockResolvedValue('test-scout-model');
        vi.spyOn(jsonErrFixture.scout, 'chat').mockRejectedValueOnce(
          new Error('Upstream chat error')
        );

        const chatErrRes = await postScout(jsonErrFixture.port, '/api/ai/scout/chat');
        expect(chatErrRes.status).toBe(500);
        const body = (await chatErrRes.json()) as Record<string, unknown>;
        expect(body).toEqual({ error: 'Upstream chat error' });
        expect(body.turnSpend).toBeUndefined();
      } finally {
        await teardownFixture(jsonErrFixture);
      }
    } finally {
      if (prevBucket === undefined) {
        delete process.env.S3_STORAGE_BUCKET;
      } else {
        process.env.S3_STORAGE_BUCKET = prevBucket;
      }
    }
  });
});
