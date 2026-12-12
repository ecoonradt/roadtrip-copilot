import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { AiService, InvalidModelError } from '../services/ai/aiService.js';
import { defaultAiService } from '../services/ai/aiRegistry.js';
import { MalformedAiResponseError } from '../services/ai/schemaParser.js';
import type { WaypointContext, DayTitleContext } from '../types/ai.js';
import type { AiUsageEvent } from '../types/spend.js';

export interface AiPluginOptions {
  aiService?: AiService;
}

interface GenerateBody {
  waypoint?: WaypointContext;
  waypoints?: WaypointContext[];
  apiKey?: string;
  preferredEngine?: string;
  modelId?: string;
}

export const aiRoutes: FastifyPluginAsync<AiPluginOptions> = async (
  fastify: FastifyInstance,
  options: AiPluginOptions
) => {
  const aiService = options.aiService || defaultAiService;

  // POST /api/copilot/generate
  fastify.post<{ Body: GenerateBody }>(
    '/api/copilot/generate',
    async (request, reply) => {
      const { waypoint, waypoints, apiKey, preferredEngine, modelId } = request.body || {};

      // Validate that at least one of waypoint or waypoints is provided
      if (!waypoint && (!waypoints || !Array.isArray(waypoints) || waypoints.length === 0)) {
        return reply.status(400).send({
          error: 'Request body must contain either "waypoint" (object) or "waypoints" (non-empty array)',
        });
      }

      if (Array.isArray(waypoints) && waypoints.length > 0) {
        request.spendContext?.setOperation('copilot_batch_alerts');
      }

      const onUsage = (event: AiUsageEvent) => {
        request.spendContext?.addAiUsage(event);
      };

      try {
        await aiService.assertAvailable(preferredEngine, apiKey);
        await aiService.resolveModelId(modelId, 'copywriter', preferredEngine);
      } catch (err: unknown) {
        if (err instanceof InvalidModelError || (err as { statusCode?: number })?.statusCode === 400) {
          return reply.status(400).send({ error: (err as Error).message });
        }
        if ((err as { statusCode?: number })?.statusCode === 503) {
          return reply.status(503).send({ error: (err as Error).message });
        }
        throw err;
      }

      try {
        // Batch generation
        if (waypoints && Array.isArray(waypoints)) {
          const batchResult = await aiService.generateBatchAlerts(waypoints, {
            apiKey,
            preferredEngine,
            modelId,
            onUsage,
          });
          return reply.status(200).send(batchResult);
        }

        // Single waypoint generation
        if (waypoint) {
          const singleResult = await aiService.generateAlert(waypoint, {
            apiKey,
            preferredEngine,
            modelId,
            onUsage,
          });
          return reply.status(200).send(singleResult);
        }
      } catch (err: unknown) {
        if (err instanceof InvalidModelError || (err as { statusCode?: number })?.statusCode === 400) {
          return reply.status(400).send({ error: (err as Error).message });
        }
        if ((err as { statusCode?: number })?.statusCode === 503) {
          return reply.status(503).send({ error: (err as Error).message });
        }
        if (err instanceof MalformedAiResponseError) {
          fastify.log.error({ err }, `AI provider returned an unusable alert payload: ${err.message}`);
          return reply.status(502).send({ error: err.message });
        }
        const message = err instanceof Error ? err.message : 'AI generation error';
        fastify.log.error({ err }, `AI alert generation failed: ${message}`);
        return reply.status(500).send({ error: message });
      }
    }
  );

  // POST /api/copilot/day-title
  fastify.post<{
    Body: Partial<DayTitleContext> & {
      apiKey?: string;
      preferredEngine?: string;
      modelId?: string;
    };
  }>(
    '/api/copilot/day-title',
    async (request, reply) => {
      const { dayNumber, stops, apiKey, preferredEngine, modelId } = request.body || {};

      if (!Array.isArray(stops) || stops.length === 0) {
        return reply.status(400).send({ error: 'Request body must contain a non-empty "stops" array' });
      }

      try {
        await aiService.assertAvailable(preferredEngine, apiKey);
        await aiService.resolveModelId(modelId, 'copywriter', preferredEngine);
      } catch (err: unknown) {
        if (err instanceof InvalidModelError || (err as { statusCode?: number })?.statusCode === 400) {
          return reply.status(400).send({ error: (err as Error).message });
        }
        if ((err as { statusCode?: number })?.statusCode === 503) {
          return reply.status(503).send({ error: (err as Error).message });
        }
        throw err;
      }
      try {
        const result = await aiService.generateDayTitle(
          { dayNumber: dayNumber ?? 1, stops },
          {
            apiKey,
            preferredEngine,
            modelId,
            onUsage: (event) => {
              request.spendContext?.addAiUsage(event);
            },
          }
        );
        return reply.status(200).send(result);
      } catch (err: unknown) {
        if (err instanceof InvalidModelError || (err as { statusCode?: number })?.statusCode === 400) {
          return reply.status(400).send({ error: (err as Error).message });
        }
        if ((err as { statusCode?: number })?.statusCode === 503) {
          return reply.status(503).send({ error: (err as Error).message });
        }
        if (err instanceof MalformedAiResponseError) {
          fastify.log.error({ err }, `AI provider returned an unusable day-title payload: ${err.message}`);
          return reply.status(502).send({ error: err.message });
        }
        const message = err instanceof Error ? err.message : 'Day title generation error';
        return reply.status(500).send({ error: message });
      }
    }
  );

  // GET /api/ai/status
  fastify.get<{ Querystring: { apiKey?: string } }>(
    '/api/ai/status',
    async (request, reply) => {
      const { apiKey } = request.query || {};
      const { statusCode, ...status } = await aiService.getStatus(apiKey);
      return reply.status(statusCode ?? 200).send(status);
    }
  );

  // GET /api/ai/health (alias)
  fastify.get<{ Querystring: { apiKey?: string } }>(
    '/api/ai/health',
    async (request, reply) => {
      const { apiKey } = request.query || {};
      const { statusCode, ...status } = await aiService.getStatus(apiKey);
      return reply.status(statusCode ?? 200).send({
        status: status.available ? 'ok' : 'unavailable',
        ...status,
      });
    }
  );
};
