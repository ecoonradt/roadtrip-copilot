import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import {
  GeocodeService,
  GeocodeUnavailableError,
  InvalidPlaceIdError,
  defaultGeocodeService,
} from '../services/geocodeService.js';
import { RouteService, defaultRouteService } from '../services/routeService.js';

export interface RoutingPluginOptions {
  geocodeService?: GeocodeService;
  routeService?: RouteService;
}

interface GeocodeQuery {
  q?: string;
}

interface AutocompleteQuery {
  q?: string;
  sessionToken?: string;
}

interface PlaceDetailsQuery {
  placeId?: string;
  sessionToken?: string;
}

interface RouteQuery {
  coords?: string;
  calibration?: string;
}

interface ErrorReply {
  status: (code: number) => { send: (body: { error: string }) => unknown };
}

function sendPlacesError(
  fastify: FastifyInstance,
  reply: ErrorReply,
  err: unknown,
  contextLabel: string
) {
  const message = err instanceof Error ? err.message : 'Unknown geocoding error';
  if (err instanceof InvalidPlaceIdError || (err as { statusCode?: number })?.statusCode === 400) {
    return reply.status(400).send({ error: message });
  }
  if (err instanceof GeocodeUnavailableError || (err as { statusCode?: number })?.statusCode === 503) {
    return reply.status(503).send({ error: message });
  }
  fastify.log.error({ err }, `${contextLabel}: ${message}`);
  const statusCode = message.includes('rate limit') ? 429 : 502;
  return reply.status(statusCode).send({ error: message });
}

export const routingRoutes: FastifyPluginAsync<RoutingPluginOptions> = async (
  fastify: FastifyInstance,
  options: RoutingPluginOptions
) => {
  const geocodeService = options.geocodeService || defaultGeocodeService;
  const routeService = options.routeService || defaultRouteService;

  // GET /api/routing/places/autocomplete?q=...&sessionToken=...
  fastify.get<{ Querystring: AutocompleteQuery }>(
    '/api/routing/places/autocomplete',
    async (request, reply) => {
      const { q, sessionToken } = request.query;

      if (!q || typeof q !== 'string' || !q.trim()) {
        return reply.status(400).send({
          error: 'Query parameter "q" is required and cannot be empty',
        });
      }

      try {
        const suggestions = await geocodeService.autocomplete(q, sessionToken);
        return reply.status(200).send(suggestions);
      } catch (err: unknown) {
        return sendPlacesError(fastify, reply, err, `Places autocomplete failed for "${q}"`);
      }
    }
  );

  // GET /api/routing/places/details?placeId=...&sessionToken=...
  fastify.get<{ Querystring: PlaceDetailsQuery }>(
    '/api/routing/places/details',
    async (request, reply) => {
      const { placeId, sessionToken } = request.query;

      if (!placeId || typeof placeId !== 'string' || !placeId.trim()) {
        return reply.status(400).send({
          error: 'Query parameter "placeId" is required and cannot be empty',
        });
      }

      try {
        const details = await geocodeService.getPlaceDetails(placeId, sessionToken);
        return reply.status(200).send(details);
      } catch (err: unknown) {
        return sendPlacesError(fastify, reply, err, `Place details failed for "${placeId}"`);
      }
    }
  );

  // GET /api/routing/geocode?q=...
  fastify.get<{ Querystring: GeocodeQuery }>(
    '/api/routing/geocode',
    async (request, reply) => {
      const { q } = request.query;

      if (!q || typeof q !== 'string' || !q.trim()) {
        return reply.status(400).send({
          error: 'Query parameter "q" is required and cannot be empty',
        });
      }

      try {
        const results = await geocodeService.geocode(q);
        return reply.status(200).send(results);
      } catch (err: unknown) {
        return sendPlacesError(fastify, reply, err, `Geocoding failed for query "${q}"`);
      }
    }
  );

  // GET /api/routing/route?coords=lon1,lat1;lon2,lat2
  fastify.get<{ Querystring: RouteQuery }>(
    '/api/routing/route',
    async (request, reply) => {
      const { coords, calibration } = request.query;

      if (!coords || typeof coords !== 'string' || !coords.trim()) {
        return reply.status(400).send({
          error: 'Query parameter "coords" is required (format: "lon1,lat1;lon2,lat2")',
        });
      }

      const parsedCalibration = calibration ? parseFloat(calibration) : undefined;
      if (calibration !== undefined && (isNaN(parsedCalibration!) || parsedCalibration! <= 0)) {
        return reply.status(400).send({
          error: 'Query parameter "calibration" must be a positive number',
        });
      }

      try {
        const route = await routeService.getRoute(coords, parsedCalibration);
        return reply.status(200).send(route);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : 'Unknown routing error';
        fastify.log.error({ err }, `Routing failed for coordinates "${coords}": ${message}`);

        // Input validation errors return 400, external service errors return 502
        const isValidationError =
          message.includes('requires at least two coordinate waypoints') ||
          message.includes('Invalid waypoint format') ||
          message.includes('must be valid numbers') ||
          message.includes('out of bounds');

        const statusCode = isValidationError ? 400 : 502;
        return reply.status(statusCode).send({ error: message });
      }
    }
  );
};
