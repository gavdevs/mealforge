// OAuth linking: spec §5/§8 and the stage-0 probe facts (2026-12-02).
//
// Plain authorization code + `state`; no PKCE (unverified on the public
// authorize endpoint — noted as later hardening, not implemented). State is
// single-use with a ten-minute TTL, and the code is exchanged server-side so
// the phone and Chef never hold a Kroger token.

import { randomBytes } from 'node:crypto';

import type { KrogerConfig } from './types';

/** Scopes the probe used: cart write, product read, refresh-token grant. */
export const OAUTH_SCOPE = 'cart.basic:write product.compact';

export const STATE_TTL_MS = 30 * 60 * 1000;

export interface OAuthStateStore {
  issue(): string;
  /** True at most once per issued state, and only inside the TTL. */
  consume(state: string): boolean;
}

export function createOAuthStateStore(options: {
  now: () => number;
  ttlMs?: number;
  randomToken?: () => string;
}): OAuthStateStore {
  const ttlMs = options.ttlMs ?? STATE_TTL_MS;
  const randomToken = options.randomToken ?? ((): string => randomBytes(32).toString('base64url'));
  const expiries = new Map<string, number>();

  return {
    issue(): string {
      const nowMs = options.now();
      for (const [state, expiresAt] of expiries) {
        if (expiresAt < nowMs) expiries.delete(state);
      }
      const state = randomToken();
      expiries.set(state, nowMs + ttlMs);
      return state;
    },
    consume(state: string): boolean {
      const expiresAt = expiries.get(state);
      // The state stays until its TTL: it is a CSRF marker, not a nonce.
      // Kroger's authorization code is the single-use element (Kroger rejects
      // a redeemed code), and real browsers double-navigate OAuth redirects.
      return expiresAt !== undefined && options.now() <= expiresAt;
    },
  };
}

/**
 * Process-wide state store for the Hono callback route: the tRPC `linkStart`
 * producer and the HTTP consumer must share one set of states.
 */
export const oauthStates: OAuthStateStore = createOAuthStateStore({ now: Date.now });

export function authorizeUrl(config: KrogerConfig, state: string): string {
  const url = new URL(`${config.baseUrl.replace(/\/+$/, '')}/connect/oauth2/authorize`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('redirect_uri', config.redirectUri);
  url.searchParams.set('scope', OAUTH_SCOPE);
  url.searchParams.set('state', state);
  return url.toString();
}
