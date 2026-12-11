import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import {
  InvalidSettingsError,
  UserSettingsService,
  type IUserSettingsService,
} from '../services/userSettingsService.js';
import { PreconditionFailedError } from '../services/itineraryStorageService.js';
import type { UserSettingsUpdate } from '../types/settings.js';

export interface SettingsPluginOptions {
  userSettingsService?: IUserSettingsService;
}

export const settingsRoutes: FastifyPluginAsync<SettingsPluginOptions> = async (
  fastify: FastifyInstance,
  options: SettingsPluginOptions
) => {
  const settingsService: IUserSettingsService =
    options.userSettingsService || new UserSettingsService();

  // GET /api/settings
  fastify.get('/api/settings', async (request, reply) => {
    const email = request.authUser?.email;
    const settings = await settingsService.getSettings(email);
    return reply.status(200).send(settings);
  });

  // PUT /api/settings
  fastify.put<{ Body: UserSettingsUpdate }>('/api/settings', async (request, reply) => {
    const email = request.authUser?.email;
    try {
      const updated = await settingsService.updateSettings(email, request.body);
      return reply.status(200).send(updated);
    } catch (err: unknown) {
      if (err instanceof InvalidSettingsError || (err as { statusCode?: number })?.statusCode === 400) {
        return reply.status(400).send({ error: (err as Error).message });
      }
      if (err instanceof PreconditionFailedError || (err as { statusCode?: number })?.statusCode === 412) {
        return reply.status(412).send({ error: (err as Error).message });
      }
      throw err;
    }
  });
};
