// Store settings: spec §4 (`kroger_settings`), §8 (`set_store`) and §12.11.
//
// One row (id = 1) for the household's Smith's store. The settings row wins
// over KROGER_LOCATION_ID; the env value pre-seeds so setup can skip the
// in-app lookup (§3a).

import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';

import type { Db } from '../../db/client';
import { krogerSettings } from '../../db/schema';
import type { KrogerSettings } from './types';

const SETTINGS_ID = 1;

export function readStoreSettings(db: Db): KrogerSettings | null {
  const row = db.select().from(krogerSettings).where(eq(krogerSettings.id, SETTINGS_ID)).get();
  if (row === undefined) return null;
  return {
    locationId: row.locationId,
    chain: row.chain,
    storeName: row.storeName,
    modality: row.modality,
  };
}

export function writeStoreSettings(
  db: Db,
  settings: KrogerSettings,
  now: () => number,
): KrogerSettings {
  const values = {
    locationId: settings.locationId,
    chain: settings.chain,
    storeName: settings.storeName,
    modality: settings.modality,
    updatedAt: new Date(now()),
  };
  db.insert(krogerSettings)
    .values({ id: SETTINGS_ID, ...values })
    .onConflictDoUpdate({ target: krogerSettings.id, set: values })
    .run();
  return readStoreSettings(db) as KrogerSettings;
}

/** Settings row first, then KROGER_LOCATION_ID; null when neither exists. */
export function resolveStore(
  db: Db,
  env: Record<string, string | undefined>,
): KrogerSettings | null {
  const stored = readStoreSettings(db);
  if (stored !== null) return stored;

  const locationId = env.KROGER_LOCATION_ID?.trim();
  if (locationId === undefined || locationId.length === 0) return null;
  return {
    locationId,
    chain: env.KROGER_CHAIN ?? '',
    storeName: env.KROGER_STORE_NAME ?? '',
    modality: 'PICKUP',
  };
}

export function requireStore(db: Db, env: Record<string, string | undefined>): KrogerSettings {
  const store = resolveStore(db, env);
  if (store === null) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'no store is set: run search_stores with your zip code, then set_store with the locationId it returns (or set KROGER_LOCATION_ID in your environment)',
    });
  }
  return store;
}
