// Test support for the linked-account path: a synthetic 32-byte token key and
// a seeded account row written through the production store (so the seeded
// ciphertext is exactly what the code reads back). No real credentials.

import type { Db } from '../../../db/client';
import { createAccountStore } from '../account';

export const TOKEN_KEY = Buffer.alloc(32, 9).toString('base64');
export const SMITHS_CHAIN = 'SMITHS';

export function krogerEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    KROGER_CLIENT_ID: 'synthetic-id',
    KROGER_CLIENT_SECRET: 'synthetic-secret',
    KROGER_TOKEN_KEY: TOKEN_KEY,
    KROGER_LOCATION_ID: '70600279',
    ...overrides,
  };
}

export function seedLinkedAccount(
  db: Db,
  env: Record<string, string | undefined>,
  now: number,
): void {
  createAccountStore({ db, env, now: () => now }).save({
    accessToken: 'synthetic-stored-access',
    refreshToken: 'synthetic-stored-refresh',
    expiresAt: now + 30 * 60 * 1000,
    scope: 'cart.basic:write product.compact offline',
  });
}
