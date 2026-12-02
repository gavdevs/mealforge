// Token lifecycle: spec §5 and §12.7.
//
// Kroger refresh tokens are single-use and rotate, so exactly one refresh may be
// in flight at a time: two writers would rotate twice and unlink the household.
// Clock, account store and token POST are injected; the factory shape is what
// makes the refresh window and the single-flight lock testable without sleeping.
//
// Encryption and the DB row live in the caller (K3). This module never logs and
// never throws tokens into an error message.

import { TRPCError } from '@trpc/server';

import type { KrogerTokenResponse, StoredAccount } from './types';

// Refresh once the access token is within five minutes of expiry.
const REFRESH_WINDOW_MS = 5 * 60 * 1000;

export interface TokenManager {
  getAccessToken(): Promise<string>;
}

export function createTokenManager(options: {
  now: () => number;
  loadAccount: () => StoredAccount | null;
  saveAccount: (account: StoredAccount) => void;
  postToken: (body: Record<string, string>) => Promise<KrogerTokenResponse>;
}): TokenManager {
  let inflight: Promise<string> | null = null;

  function unlinked(): TRPCError {
    return new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'no Kroger account is linked: link it again, then retry',
    });
  }

  async function refresh(): Promise<string> {
    const account = options.loadAccount();
    if (account === null) throw unlinked();

    const response = await options.postToken({
      grant_type: 'refresh_token',
      refresh_token: account.refreshToken,
    });

    // Persist from every token response before returning: the old refresh token
    // is dead the moment Kroger answers.
    options.saveAccount({
      accessToken: response.access_token,
      refreshToken: response.refresh_token,
      expiresAt: options.now() + response.expires_in * 1000,
      scope: response.scope,
    });

    return response.access_token;
  }

  return {
    async getAccessToken(): Promise<string> {
      if (inflight !== null) return inflight;

      const account = options.loadAccount();
      if (account === null) throw unlinked();

      if (options.now() < account.expiresAt - REFRESH_WINDOW_MS) {
        return account.accessToken;
      }
      if (account.refreshToken.length === 0) throw unlinked();

      inflight = refresh().finally(() => {
        inflight = null;
      });
      return inflight;
    },
  };
}
