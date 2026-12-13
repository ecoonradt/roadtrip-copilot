import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import {
  calculateSpendBillingSummary,
  GLOBAL_SERVICE_PRICING,
  validateRecoveryFactor,
} from '../services/spendMath.js';
import {
  SpendLedgerService,
  type ISpendLedgerService,
} from '../services/spendLedgerService.js';
import type { UserSpendResponse } from '../types/spend.js';

export interface SpendPluginOptions {
  spendLedgerService?: ISpendLedgerService;
  recoveryFactor?: string;
}

export const spendRoutes: FastifyPluginAsync<SpendPluginOptions> = async (
  fastify: FastifyInstance,
  options: SpendPluginOptions
) => {
  const spendLedgerService: ISpendLedgerService =
    options.spendLedgerService ?? new SpendLedgerService();
  const recoveryFactor =
    options.recoveryFactor !== undefined
      ? validateRecoveryFactor(options.recoveryFactor, 'recoveryFactor')
      : GLOBAL_SERVICE_PRICING.recoveryFactor;

  // GET /api/spend - Return the authenticated user's persisted spend ledger plus recovery billing summary
  fastify.get('/api/spend', async (request, reply) => {
    const email = request.authUser?.email;
    const ledger = await spendLedgerService.getLedger(email);
    const billing = calculateSpendBillingSummary(ledger.totals.totalCostNanos, recoveryFactor);
    const response: UserSpendResponse = {
      ...ledger,
      billing,
    };
    return reply.status(200).send(response);
  });
};
