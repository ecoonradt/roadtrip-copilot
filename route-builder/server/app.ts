import fastify, { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import cookie from '@fastify/cookie';
import { routingRoutes, RoutingPluginOptions } from './routes/routing.js';
import { aiRoutes, AiPluginOptions } from './routes/ai.js';
import { scoutRoutes, ScoutPluginOptions } from './routes/scout.js';
import { deviceRoutes, DevicePluginOptions } from './routes/device.js';
import { itineraryRoutes, ItineraryPluginOptions } from './routes/itineraries.js';
import { authRoutes, AuthPluginOptions } from './routes/auth.js';
import { settingsRoutes, SettingsPluginOptions } from './routes/settings.js';
import { spendRoutes, SpendPluginOptions } from './routes/spend.js';
import { AuthService } from './services/authService.js';
import { createAuthGuard } from './hooks/authGuard.js';
import {
  ActiveSpendTurnContext,
  resolveTrackedSpendOperation,
  runWithSpendTurnContext,
} from './services/spendInfraMeter.js';
import {
  GLOBAL_SERVICE_PRICING,
  validateRecoveryFactor,
} from './services/spendMath.js';
import { SpendLedgerService } from './services/spendLedgerService.js';
import type { TurnStatus } from './types/spend.js';

declare module 'fastify' {
  interface FastifyRequest {
    spendContext?: ActiveSpendTurnContext;
  }
}

export interface AppOptions
  extends RoutingPluginOptions,
    AiPluginOptions,
    ScoutPluginOptions,
    DevicePluginOptions,
    ItineraryPluginOptions,
    AuthPluginOptions,
    SettingsPluginOptions,
    SpendPluginOptions {
  logger?: boolean;
}

function isRequestAborted(
  request: FastifyRequest,
  reply: FastifyReply,
  spendContext: ActiveSpendTurnContext
): boolean {
  return (
    spendContext.isAborted() ||
    reply.raw.destroyed ||
    Boolean(request.raw.socket?.destroyed) ||
    (request.raw.destroyed && !request.raw.readableEnded) ||
    Boolean(request.raw.aborted)
  );
}

export function createApp(options: AppOptions = {}): FastifyInstance {
  const app = fastify({
    logger: options.logger ?? false,
  });

  const authService = options.authService ?? new AuthService();
  const spendLedgerService = options.spendLedgerService ?? new SpendLedgerService();
  const resolvedRecoveryFactor =
    options.recoveryFactor !== undefined
      ? validateRecoveryFactor(options.recoveryFactor, 'recoveryFactor')
      : GLOBAL_SERVICE_PRICING.recoveryFactor;
  const spendPricing =
    options.recoveryFactor !== undefined
      ? { ...GLOBAL_SERVICE_PRICING, recoveryFactor: resolvedRecoveryFactor }
      : GLOBAL_SERVICE_PRICING;

  // Register cookie parser
  app.register(cookie);

  // Register CORS: restrict to local development origins and configured public origin; disallow arbitrary external origins
  const allowedOrigins: (string | RegExp)[] = [
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://localhost:3001',
    'http://127.0.0.1:3001',
  ];
  if (process.env.PUBLIC_BASE_URL) {
    try {
      allowedOrigins.push(new URL(process.env.PUBLIC_BASE_URL).origin);
    } catch {
      // Ignore invalid URL
    }
  }
  if (process.env.ALLOWED_HOSTS) {
    const hosts = process.env.ALLOWED_HOSTS.split(/[,;\s]+/);
    for (const h of hosts) {
      const trimmed = h.trim();
      if (trimmed) {
        allowedOrigins.push(`https://${trimmed}`);
        allowedOrigins.push(`http://${trimmed}`);
      }
    }
  }

  app.register(cors, {
    origin: allowedOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    exposedHeaders: ['ETag'],
  });

  // Bind AsyncLocalStorage spend context at request entry so downstream hooks, services, and S3 calls share one turn scope
  app.addHook('onRequest', (request, reply, done) => {
    const routeUrl = request.routeOptions?.url;
    if (!routeUrl) {
      done();
      return;
    }
    const operation = resolveTrackedSpendOperation(request.method, routeUrl);
    if (!operation) {
      done();
      return;
    }
    const context = new ActiveSpendTurnContext({ operation, pricing: spendPricing });
    request.spendContext = context;
    reply.raw.once('close', () => {
      if (!reply.raw.writableEnded) {
        context.markAborted();
      }
    });
    runWithSpendTurnContext(context, () => done());
  });

  // Register auth guard hook for /api/*
  app.addHook('preHandler', createAuthGuard(authService));

  // Populate authenticated email only after authGuard succeeds (401/403 rejections never write spend records)
  app.addHook('preHandler', async (request) => {
    if (request.spendContext && request.authUser?.email) {
      request.spendContext.setEmail(request.authUser.email);
    }
  });

  app.addHook('onError', async (request) => {
    request.spendContext?.markError();
  });

  app.addHook('onSend', async (request, reply, payload) => {
    const spendContext = request.spendContext;
    if (!spendContext) {
      return payload;
    }

    if (typeof payload === 'string') {
      spendContext.addResponseBytes(Buffer.byteLength(payload, 'utf-8'));
    } else if (Buffer.isBuffer(payload) || payload instanceof Uint8Array) {
      spendContext.addResponseBytes(payload.byteLength);
    }

    if (!spendContext.isManualFlush()) {
      const status: TurnStatus = isRequestAborted(request, reply, spendContext)
        ? 'aborted'
        : spendContext.hasError() || reply.statusCode >= 500
        ? 'error'
        : 'success';
      await spendContext.flushOnce(status, spendLedgerService, request.log);
    }

    return payload;
  });

  app.addHook('onResponse', async (request, reply) => {
    const spendContext = request.spendContext;
    if (!spendContext || spendContext.isManualFlush() || spendContext.isFlushed()) {
      return;
    }
    const status: TurnStatus = isRequestAborted(request, reply, spendContext)
      ? 'aborted'
      : spendContext.hasError() || reply.statusCode >= 500
      ? 'error'
      : 'success';
    await spendContext.flushOnce(status, spendLedgerService, request.log);
  });

  // Health check endpoint
  app.get('/api/health', { config: { isPublic: true } }, async () => {
    return { status: 'ok', timestamp: new Date().toISOString() };
  });

  // Register auth routes
  app.register(authRoutes, {
    authService,
  });

  // Register routing and geocoding proxy routes
  app.register(routingRoutes, {
    geocodeService: options.geocodeService,
    routeService: options.routeService,
  });

  // Register AI co-pilot generation routes
  app.register(aiRoutes, {
    aiService: options.aiService,
  });

  // Register Route Scout conversational routes
  app.register(scoutRoutes, {
    scoutService: options.scoutService,
    aiService: options.aiService,
    keepAliveIntervalMs: options.keepAliveIntervalMs,
    spendLedgerService,
  });

  // Register device and handoff routes
  app.register(deviceRoutes, {
    deviceService: options.deviceService,
  });

  // Register itinerary storage and discovery routes
  app.register(itineraryRoutes, {
    storageService: options.storageService,
  });

  // Register per-user settings routes
  app.register(settingsRoutes, {
    userSettingsService: options.userSettingsService,
  });

  // Register authenticated per-user spend ledger inspection route
  app.register(spendRoutes, {
    spendLedgerService,
    recoveryFactor: resolvedRecoveryFactor,
  });

  return app;
}
