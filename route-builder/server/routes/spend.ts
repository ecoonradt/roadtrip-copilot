import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import {
  SpendLedgerService,
  type ISpendLedgerService,
} from '../services/spendLedgerService.js';

export interface SpendPluginOptions {
  spendLedgerService?: ISpendLedgerService;
}

export const spendRoutes: FastifyPluginAsync<SpendPluginOptions> = async (
  fastify: FastifyInstance,
  options: SpendPluginOptions
) => {
  const spendLedgerService: ISpendLedgerService =
    options.spendLedgerService ?? new SpendLedgerService();

  // GET /api/spend - Return the authenticated user's persisted spend ledger
  fastify.get('/api/spend', async (request, reply) => {
    const email = request.authUser?.email;
    const ledger = await spendLedgerService.getLedger(email);
    return reply.status(200).send(ledger);
  });
};
