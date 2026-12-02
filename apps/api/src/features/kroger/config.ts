// Configuration: spec §3a and §12.11.
//
// A missing value is an instruction to the self-hoster, never a stack trace.
// Nothing here reads process.env directly: the caller passes the environment in,
// which keeps the module pure and the messages testable.

import { TRPCError } from '@trpc/server';

import type { KrogerConfig, KrogerSettings } from './types';

const DEFAULT_APP_URL = 'http://localhost:3000';

function missing(name: string, instruction: string): TRPCError {
  return new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: `set ${name} in your environment, then restart: ${instruction}`,
  });
}

export function readKrogerConfig(env: Record<string, string | undefined>): KrogerConfig {
  const clientId = env.KROGER_CLIENT_ID;
  if (clientId === undefined || clientId.trim().length === 0) {
    throw missing(
      'KROGER_CLIENT_ID',
      'register a Kroger developer app and copy its client ID into the environment',
    );
  }

  const clientSecret = env.KROGER_CLIENT_SECRET;
  if (clientSecret === undefined || clientSecret.trim().length === 0) {
    throw missing(
      'KROGER_CLIENT_SECRET',
      'copy the client secret of the same Kroger developer app into the environment',
    );
  }

  const appUrl = env.APP_URL ?? DEFAULT_APP_URL;
  const redirectUri = env.KROGER_REDIRECT_URI ?? `${appUrl.replace(/\/+$/, '')}/kroger/callback`;

  return {
    clientId,
    clientSecret,
    redirectUri,
    baseUrl: env.KROGER_API_BASE ?? 'https://api.kroger.com/v1',
  };
}

export function requireStoreSettings(settings: KrogerSettings | null): KrogerSettings {
  if (settings === null) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'no store is set: run search_stores with your zip code, then set_store with the locationId it returns',
    });
  }
  return settings;
}
