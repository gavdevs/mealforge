import { z } from 'zod';

import { publicProcedure, router } from '../../trpcInit';
import { createKrogerService, type KrogerDeps } from './service';

const DEFAULT_DEPS: KrogerDeps = {
  env: process.env,
  fetch: (...args: Parameters<typeof fetch>) => fetch(...args),
  now: Date.now,
};

/**
 * Factory so tests can inject env/fetch/clock; production uses the defaults
 * (process.env, global fetch, real clock) via `krogerRouter` below.
 */
export function createKrogerRouter(deps: KrogerDeps = DEFAULT_DEPS) {
  const service = createKrogerService(deps);

  return router({
    status: publicProcedure.query(() => service.status()),
    pricePlan: publicProcedure
      .input(z.object({ planId: z.number().int().positive().optional() }).default({}))
      .query(({ ctx, input }) => service.pricePlan(ctx.db, input.planId)),
  });
}

export const krogerRouter = createKrogerRouter();
