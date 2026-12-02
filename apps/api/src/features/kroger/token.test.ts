// Specs: docs/kroger-integration-spec.md §5 (token lifecycle) and §12.7.
// The HTTP boundary is faked; persistence is injected so the test never
// touches SQLite, crypto or the network.
import { describe, expect, it } from 'vitest';

import { rotatedTokenResponse } from './__fixtures__/tokenResponse';
import type { KrogerTokenResponse } from './__fixtures__/types';

interface StoredAccount {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scope: string;
}

interface TokenManagerOptions {
  now: () => number;
  loadAccount: () => StoredAccount | null;
  saveAccount: (account: StoredAccount) => void;
  postToken: (body: Record<string, string>) => Promise<KrogerTokenResponse>;
}

interface TokenManager {
  getAccessToken(): Promise<string>;
}

interface TokenApi {
  createTokenManager(options: TokenManagerOptions): TokenManager;
}

// Dynamic import keeps each spec failing on its own line while the module is
// still missing; a static import would collapse the whole file at collection.
async function tokenApi(): Promise<TokenApi> {
  return (await import('./token')) as unknown as TokenApi;
}

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const MINUTE = 60 * 1000;

function account(overrides: Partial<StoredAccount> = {}): StoredAccount {
  return {
    accessToken: 'synthetic-access-original',
    refreshToken: 'synthetic-refresh-original',
    expiresAt: NOW + 30 * MINUTE,
    scope: 'cart.basic:write profile.compact',
    ...overrides,
  };
}

interface Harness {
  manager: TokenManager;
  stored: () => StoredAccount | null;
  tokenRequests: () => number;
  requestBodies: () => Record<string, string>[];
  advance: (ms: number) => void;
}

async function harness(initial: StoredAccount): Promise<Harness> {
  const { createTokenManager } = await tokenApi();
  let stored: StoredAccount | null = initial;
  let nowMs = NOW;
  const bodies: Record<string, string>[] = [];

  const manager = createTokenManager({
    now: () => nowMs,
    loadAccount: () => stored,
    saveAccount: (next) => {
      stored = next;
    },
    postToken: async (body) => {
      bodies.push(body);
      // yield so overlapping callers really overlap
      await Promise.resolve();
      return rotatedTokenResponse;
    },
  });

  return {
    manager,
    stored: () => stored,
    tokenRequests: () => bodies.length,
    requestBodies: () => bodies,
    advance: (ms) => {
      nowMs += ms;
    },
  };
}

describe('token manager', () => {
  it('returns the stored access token while it is outside the refresh window', async () => {
    const h = await harness(account());
    expect(await h.manager.getAccessToken()).toBe('synthetic-access-original');
    expect(h.tokenRequests()).toBe(0);
  });

  it('refreshes when the access token is inside the five-minute window', async () => {
    const h = await harness(account({ expiresAt: NOW + 4 * MINUTE }));
    expect(await h.manager.getAccessToken()).toBe(rotatedTokenResponse.access_token);
    expect(h.tokenRequests()).toBe(1);
  });

  it('makes exactly one token request for concurrent callers during a refresh', async () => {
    const h = await harness(account({ expiresAt: NOW - 1000 }));

    const tokens = await Promise.all([
      h.manager.getAccessToken(),
      h.manager.getAccessToken(),
      h.manager.getAccessToken(),
    ]);

    expect(h.tokenRequests()).toBe(1);
    expect(tokens).toEqual([
      rotatedTokenResponse.access_token,
      rotatedTokenResponse.access_token,
      rotatedTokenResponse.access_token,
    ]);
  });

  it('persists the rotated refresh token and sends it on the next refresh', async () => {
    const h = await harness(account({ expiresAt: NOW - 1000 }));

    await h.manager.getAccessToken();

    expect(h.requestBodies()[0]?.refresh_token).toBe('synthetic-refresh-original');
    const saved = h.stored();
    expect(saved?.refreshToken).toBe('synthetic-refresh-rotated');
    expect(saved?.accessToken).toBe(rotatedTokenResponse.access_token);
    expect(saved?.expiresAt).toBe(NOW + rotatedTokenResponse.expires_in * 1000);

    h.advance(rotatedTokenResponse.expires_in * 1000 + MINUTE);
    await h.manager.getAccessToken();

    expect(h.tokenRequests()).toBe(2);
    expect(h.requestBodies()[1]?.refresh_token).toBe('synthetic-refresh-rotated');
  });
});
