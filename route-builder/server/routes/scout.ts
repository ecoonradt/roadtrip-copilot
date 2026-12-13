import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { ScoutService } from '../services/scout/scoutService.js';
import { defaultAiService } from '../services/ai/aiRegistry.js';
import { AiService, InvalidModelError, UnknownAiProviderError } from '../services/ai/aiService.js';
import { MalformedAiResponseError } from '../services/ai/schemaParser.js';
import type { ActiveSpendTurnContext } from '../services/spendInfraMeter.js';
import {
  SpendLedgerService,
  type ISpendLedgerService,
} from '../services/spendLedgerService.js';
import type { ScoutChatRequest, ScoutScope } from '../types/scout.js';
import type { TurnSpendSnapshot, TurnStatus } from '../types/spend.js';

export interface ScoutPluginOptions {
  scoutService?: ScoutService;
  aiService?: AiService;
  keepAliveIntervalMs?: number;
  spendLedgerService?: ISpendLedgerService;
}

interface ChatBody extends ScoutChatRequest {
  apiKey?: string;
  preferredEngine?: string;
  modelId?: string;
}

interface QuickPromptsQuery {
  type?: 'day' | 'waypoint';
  dayNumber?: string;
  waypointId?: string;
  waypointName?: string;
}

function trySnapshotTurnSpend(
  spendContext: ActiveSpendTurnContext | undefined,
  logger: { warn: (obj: unknown, msg?: string) => void }
): TurnSpendSnapshot | undefined {
  if (!spendContext) return undefined;
  try {
    return spendContext.snapshotTurnSpend();
  } catch (err: unknown) {
    logger.warn(
      { err, turnId: spendContext.turnId },
      `Failed to snapshot turn spend: ${err instanceof Error ? err.message : String(err)}`
    );
    return undefined;
  }
}

export const scoutRoutes: FastifyPluginAsync<ScoutPluginOptions> = async (
  fastify: FastifyInstance,
  options: ScoutPluginOptions
) => {
  const scoutService =
    options.scoutService ||
    new ScoutService({ aiService: options.aiService ?? defaultAiService });
  const spendLedgerService = options.spendLedgerService ?? new SpendLedgerService();

  // POST /api/ai/scout/chat
  fastify.post<{ Body: ChatBody }>('/api/ai/scout/chat', async (request, reply) => {
    const { scope, messages, tripContext, sessionId, apiKey, preferredEngine, modelId } = request.body || {};

    if (!scope || !scope.type) {
      return reply.status(400).send({
        error: 'Request body must contain a valid "scope" object with "type" ("day" | "waypoint")',
      });
    }

    if (!Array.isArray(messages) || messages.length === 0) {
      return reply.status(400).send({
        error: 'Request body must contain a non-empty "messages" array',
      });
    }

    if (!tripContext || !Array.isArray(tripContext.waypoints)) {
      return reply.status(400).send({
        error: 'Request body must contain a valid "tripContext" object with "waypoints" array',
      });
    }

    if (tripContext.waypoints.length > 100) {
      return reply.status(400).send({
        error: 'Request body "tripContext.waypoints" must not exceed 100 waypoints',
      });
    }

    const spendContext = request.spendContext;
    const abortController = new AbortController();
    const socket = request.raw.socket;
    let chatClosed = Boolean(
      reply.raw.destroyed ||
      request.raw.socket?.destroyed ||
      !request.raw.socket
    );

    const onChatClose = () => {
      chatClosed = true;
      spendContext?.markAborted();
      abortController.abort();
    };

    reply.raw.on('close', onChatClose);
    socket?.on('close', onChatClose);

    const isConnectionLost = () =>
      chatClosed ||
      abortController.signal.aborted ||
      reply.raw.destroyed ||
      Boolean(socket?.destroyed);

    spendContext?.setManualFlush(true);
    try {
      if (isConnectionLost()) {
        return;
      }

      try {
        scoutService.validateProvider(preferredEngine);
        await scoutService.assertAvailable(preferredEngine, apiKey);
        await scoutService.resolveModelId(modelId, preferredEngine);
      } catch (err: unknown) {
        if (isConnectionLost()) {
          return;
        }
        spendContext?.setManualFlush(false);
        if (
          err instanceof InvalidModelError ||
          err instanceof UnknownAiProviderError ||
          (err as { statusCode?: number })?.statusCode === 400
        ) {
          return reply.status(400).send({ error: (err as Error).message });
        }
        if ((err as { statusCode?: number })?.statusCode === 503) {
          return reply.status(503).send({ error: (err as Error).message });
        }
        throw err;
      }

      if (isConnectionLost()) {
        return;
      }

      try {
        const response = await scoutService.chat(
          { scope, messages, tripContext, sessionId, modelId },
          {
            apiKey,
            preferredEngine,
            modelId,
            abortSignal: abortController.signal,
            onUsage: (event) => {
              spendContext?.addAiUsage(event);
            },
            onToolUsage: (event) => {
              spendContext?.addToolUsage(event);
            },
          }
        );
        if (isConnectionLost()) {
          return;
        }
        const turnSpend = trySnapshotTurnSpend(spendContext, fastify.log);
        spendContext?.setManualFlush(false);
        return reply.status(200).send(turnSpend ? { ...response, turnSpend } : response);
      } catch (err: unknown) {
        if (isConnectionLost()) {
          return;
        }
        spendContext?.setManualFlush(false);
        if (err instanceof InvalidModelError || (err as { statusCode?: number })?.statusCode === 400) {
          return reply.status(400).send({ error: (err as Error).message });
        }
        if ((err as { statusCode?: number })?.statusCode === 503) {
          return reply.status(503).send({ error: (err as Error).message });
        }
        if (err instanceof MalformedAiResponseError) {
          fastify.log.error({ err }, `AI provider returned an unusable Route Scout response: ${err.message}`);
          return reply.status(502).send({ error: err.message });
        }
        const message = err instanceof Error ? err.message : 'Route Scout error';
        fastify.log.error({ err }, `Route Scout chat failed: ${message}`);
        return reply.status(500).send({ error: message });
      }
    } finally {
      reply.raw.removeListener('close', onChatClose);
      socket?.removeListener('close', onChatClose);
      if (!reply.sent && isConnectionLost()) {
        spendContext?.markAborted();
        await spendContext?.flushOnce('aborted', spendLedgerService, fastify.log);
      } else {
        spendContext?.setManualFlush(false);
      }
    }
  });

  // POST /api/ai/scout/chat/stream (SSE streaming)
  fastify.post<{ Body: ChatBody }>('/api/ai/scout/chat/stream', async (request, reply) => {
    const { scope, messages, tripContext, sessionId, apiKey, preferredEngine, modelId } = request.body || {};

    if (
      !scope ||
      !scope.type ||
      !Array.isArray(messages) ||
      messages.length === 0 ||
      !tripContext ||
      !Array.isArray(tripContext.waypoints)
    ) {
      return reply.status(400).send({
        error: 'Invalid request payload for Scout chat stream',
      });
    }

    if (tripContext.waypoints.length > 100) {
      return reply.status(400).send({
        error: 'Request body "tripContext.waypoints" must not exceed 100 waypoints',
      });
    }

    const spendContext = request.spendContext;
    const abortController = new AbortController();
    let preStreamClosed = Boolean(
      reply.raw.destroyed ||
      request.raw.socket?.destroyed ||
      !request.raw.socket
    );

    const onPreStreamClose = () => {
      preStreamClosed = true;
      spendContext?.markAborted();
      abortController.abort();
    };

    reply.raw.on('close', onPreStreamClose);
    const socket = request.raw.socket;
    socket?.on('close', onPreStreamClose);

    let resolvedModelId: string | undefined;
    spendContext?.setManualFlush(true);
    try {
      if (preStreamClosed || abortController.signal.aborted) {
        return;
      }

      scoutService.validateProvider(preferredEngine);
      await scoutService.assertAvailable(preferredEngine, apiKey);
      resolvedModelId = await scoutService.resolveModelId(modelId, preferredEngine);

      if (
        preStreamClosed ||
        abortController.signal.aborted ||
        reply.raw.destroyed ||
        socket?.destroyed
      ) {
        return;
      }
    } catch (err: unknown) {
      if (
        preStreamClosed ||
        abortController.signal.aborted ||
        reply.raw.destroyed ||
        socket?.destroyed
      ) {
        return;
      }
      spendContext?.setManualFlush(false);
      if (
        err instanceof InvalidModelError ||
        err instanceof UnknownAiProviderError ||
        (err as { statusCode?: number })?.statusCode === 400
      ) {
        return reply.status(400).send({ error: (err as Error).message });
      }
      if ((err as { statusCode?: number })?.statusCode === 503) {
        return reply.status(503).send({ error: (err as Error).message });
      }
      throw err;
    } finally {
      reply.raw.removeListener('close', onPreStreamClose);
      socket?.removeListener('close', onPreStreamClose);
      if (
        !reply.sent &&
        (preStreamClosed ||
          abortController.signal.aborted ||
          reply.raw.destroyed ||
          Boolean(socket?.destroyed))
      ) {
        spendContext?.markAborted();
        await spendContext?.flushOnce('aborted', spendLedgerService, fastify.log);
      }
    }

    if (
      preStreamClosed ||
      abortController.signal.aborted ||
      reply.raw.destroyed ||
      socket?.destroyed
    ) {
      return;
    }

    reply.raw.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    reply.raw.setHeader('Cache-Control', 'no-cache, no-transform');
    reply.raw.setHeader('Connection', 'keep-alive');
    reply.raw.setHeader('X-Accel-Buffering', 'no');
    reply.raw.flushHeaders?.();

    let streamClosed = false;
    let streamFailed = false;
    let keepAliveTimer: ReturnType<typeof setInterval> | undefined;

    const clearKeepAlive = () => {
      if (keepAliveTimer !== undefined) {
        clearInterval(keepAliveTimer);
        keepAliveTimer = undefined;
      }
    };

    const writeRaw = (chunk: string) => {
      if (!streamClosed && !reply.raw.writableEnded && !reply.raw.destroyed) {
        spendContext?.addResponseBytes(Buffer.byteLength(chunk, 'utf-8'));
        reply.raw.write(chunk);
      }
    };

    const onClose = () => {
      streamClosed = true;
      clearKeepAlive();
      spendContext?.markAborted();
      abortController.abort();
    };

    const sendEvent = (event: string, data: unknown) => {
      writeRaw(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    try {
      reply.raw.on('close', onClose);
      socket?.on('close', onClose);
      writeRaw(': ping\n\n');
      keepAliveTimer = setInterval(() => {
        writeRaw(': keep-alive\n\n');
      }, options.keepAliveIntervalMs ?? 15_000);

      await scoutService.chatStream(
        { scope, messages, tripContext, sessionId, modelId: resolvedModelId },
        (streamEvent) => {
          if (streamEvent.event === 'done') {
            const turnSpend = trySnapshotTurnSpend(spendContext, fastify.log);
            sendEvent(
              'done',
              turnSpend ? { ...streamEvent.data, turnSpend } : streamEvent.data
            );
          } else {
            sendEvent(streamEvent.event, streamEvent.data);
          }
        },
        {
          apiKey,
          preferredEngine,
          modelId: resolvedModelId,
          abortSignal: abortController.signal,
          onUsage: (event) => {
            spendContext?.addAiUsage(event);
          },
          onToolUsage: (event) => {
            spendContext?.addToolUsage(event);
          },
        }
      );
    } catch (err: unknown) {
      if (abortController.signal.aborted || streamClosed) {
        return;
      }
      streamFailed = true;
      const message = err instanceof Error ? err.message : 'Route Scout streaming error';
      fastify.log.error({ err }, `Route Scout stream failed: ${message}`);
      const turnSpend = trySnapshotTurnSpend(spendContext, fastify.log);
      const includeTurnSpend =
        turnSpend !== undefined &&
        (turnSpend.rawTotalCostNanos > 0 || turnSpend.aiCalls > 0);
      sendEvent(
        'error',
        includeTurnSpend ? { error: message, turnSpend } : { error: message }
      );
    } finally {
      streamClosed = true;
      clearKeepAlive();
      reply.raw.removeListener('close', onClose);
      socket?.removeListener('close', onClose);
      const finalStatus: TurnStatus =
        abortController.signal.aborted ||
        reply.raw.destroyed ||
        Boolean(socket?.destroyed) ||
        Boolean(spendContext?.isAborted())
          ? 'aborted'
          : streamFailed
          ? 'error'
          : 'success';
      try {
        await spendContext?.flushOnce(finalStatus, spendLedgerService, fastify.log);
      } finally {
        if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      }
    }
    return reply;
  });

  // GET /api/ai/scout/quick-prompts
  fastify.get<{ Querystring: QuickPromptsQuery }>('/api/ai/scout/quick-prompts', async (request, reply) => {
    const { type = 'day', dayNumber, waypointId, waypointName } = request.query || {};

    const scope: ScoutScope = {
      type: type === 'waypoint' ? 'waypoint' : 'day',
      dayNumber: dayNumber ? parseInt(dayNumber, 10) : undefined,
      waypointId,
      waypointName,
    };

    const prompts = scoutService.getQuickPrompts(scope);
    return reply.status(200).send({ prompts });
  });
};
