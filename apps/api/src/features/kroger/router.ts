import { z } from 'zod';

import { publicProcedure, router } from '../../trpcInit';
import { createKrogerService, type KrogerDeps } from './service';
import type { Modality } from './types';

const DEFAULT_DEPS: KrogerDeps = {
  env: process.env,
  fetch: (...args: Parameters<typeof fetch>) => fetch(...args),
  now: Date.now,
};

export const modalitySchema = z.enum(['PICKUP', 'DELIVERY']);

const planIdInput = z.object({ planId: z.number().int().positive().optional() }).default({});

/**
 * Factory so tests can inject env/fetch/clock; production uses the defaults
 * (process.env, global fetch, real clock) via `krogerRouter` below.
 */
export function createKrogerRouter(deps: KrogerDeps = DEFAULT_DEPS) {
  const service = createKrogerService(deps);

  return router({
    status: publicProcedure.query(({ ctx }) => service.status(ctx.db)),
    searchStores: publicProcedure
      .input(z.object({ zipCode: z.string().regex(/^\d{5}$/, 'use a five-digit US zip code') }))
      .query(({ input }) => service.searchStores(input.zipCode)),
    setStore: publicProcedure
      .input(z.object({ locationId: z.string().min(1) }))
      .mutation(({ ctx, input }) => service.setStore(ctx.db, input)),
    linkStart: publicProcedure.mutation(() => service.linkStart()),
    unlinkKrogerAccount: publicProcedure.mutation(({ ctx }) => {
      service.unlink(ctx.db);
      return service.status(ctx.db);
    }),
    pricePlan: publicProcedure
      .input(planIdInput)
      .query(({ ctx, input }) => service.pricePlan(ctx.db, input.planId)),
    // §8: the grocery page's read of what the last pricing run picked.
    matches: publicProcedure
      .input(z.object({ planId: z.number().int().positive() }))
      .query(({ ctx, input }) => service.matches(ctx.db, input.planId)),
    refreshMatches: publicProcedure
      .input(z.object({ planId: z.number().int().positive() }))
      .mutation(({ ctx, input }) => service.pricePlan(ctx.db, input.planId)),
    pushCart: publicProcedure
      .input(
        z
          .object({
            planId: z.number().int().positive().optional(),
            confirm: z.boolean().default(false),
            modality: modalitySchema.optional(),
          })
          .default({ confirm: false }),
      )
      .mutation(({ ctx, input }) =>
        service.pushPlan(ctx.db, {
          planId: input.planId,
          confirm: input.confirm,
          modality: input.modality as Modality | undefined,
        }),
      ),
    pushChoices: publicProcedure
      .input(
        z.object({
          planId: z.number().int().positive().optional(),
          confirm: z.boolean().default(false),
          modality: modalitySchema.optional(),
          picks: z
            .array(
              z.object({
                name: z.string().min(1),
                upc: z.string().min(1),
                quantity: z.number().int().positive(),
              }),
            )
            .min(1),
        }),
      )
      .mutation(({ ctx, input }) =>
        service.pushChoices(ctx.db, {
          planId: input.planId,
          confirm: input.confirm,
          ...(input.modality !== undefined ? { modality: input.modality as Modality } : {}),
          picks: input.picks,
        }),
      ),
  });
}

export const krogerRouter = createKrogerRouter();
