// Linked-account store and user-token lifecycle: spec §4, §5 and §12.7.
//
// Refresh tokens are single-use and rotate, so exactly one refresh may be in
// flight: two writers would rotate twice and unlink the household. The lock is
// per DB row (one household per instance, P-1), and the rotated token is
// persisted before the new access token is handed out.
//
// Ciphertext never leaves this module: `load()` returns plaintext only to
// in-process callers, and `describe()` exposes metadata without decrypting.

import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';
import { z } from 'zod';

import type { Db } from '../../db/client';
import { krogerAccount } from '../../db/schema';
import { readKrogerConfig } from './config';
import { decodeTokenKey, decryptToken, encryptToken } from './crypto';
import type { KrogerConfig, KrogerTokenResponse, StoredAccount } from './types';

const REFRESH_WINDOW_MS = 5 * 60 * 1000;
const ACCOUNT_ID = 1;

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
  token_type: z.string().optional(),
  refresh_token: z.string().optional(),
  scope: z.string().optional(),
});

export interface AccountDescription {
  linkedAt: number;
  expiresAt: number;
  scope: string;
}

export interface AccountStore {
  load(): StoredAccount | null;
  describe(): AccountDescription | null;
  save(account: StoredAccount): void;
  clear(): void;
}

export function createAccountStore(options: {
  db: Db;
  env: Record<string, string | undefined>;
  now: () => number;
}): AccountStore {
  function row(): typeof krogerAccount.$inferSelect | undefined {
    return options.db.select().from(krogerAccount).where(eq(krogerAccount.id, ACCOUNT_ID)).get();
  }

  return {
    load(): StoredAccount | null {
      const stored = row();
      if (stored === undefined) return null;
      const key = decodeTokenKey(options.env);
      return {
        accessToken: decryptToken(stored.accessToken, key),
        refreshToken: decryptToken(stored.refreshToken, key),
        expiresAt: stored.expiresAt.getTime(),
        scope: stored.scope,
      };
    },

    describe(): AccountDescription | null {
      const stored = row();
      if (stored === undefined) return null;
      return {
        linkedAt: stored.linkedAt.getTime(),
        expiresAt: stored.expiresAt.getTime(),
        scope: stored.scope,
      };
    },

    save(account: StoredAccount): void {
      const key = decodeTokenKey(options.env);
      const existing = row();
      const nowMs = options.now();
      const values = {
        accessToken: encryptToken(account.accessToken, key),
        refreshToken: encryptToken(account.refreshToken, key),
        scope: account.scope,
        expiresAt: new Date(account.expiresAt),
        updatedAt: new Date(nowMs),
      };
      if (existing === undefined) {
        options.db
          .insert(krogerAccount)
          .values({ id: ACCOUNT_ID, ...values, linkedAt: new Date(nowMs) })
          .run();
        return;
      }
      // linked_at stays from the first link; updated_at moves on every rotation.
      options.db.update(krogerAccount).set(values).where(eq(krogerAccount.id, ACCOUNT_ID)).run();
    },

    clear(): void {
      options.db.delete(krogerAccount).where(eq(krogerAccount.id, ACCOUNT_ID)).run();
    },
  };
}

function unlinked(
  message = 'no Kroger account is linked: run link_kroger_account, then retry',
): TRPCError {
  return new TRPCError({ code: 'UNAUTHORIZED', message });
}

function tokenRequestError(
  status: number,
  reLink: boolean,
  dead: boolean,
  detail?: string,
): TRPCError {
  if (dead) {
    return new TRPCError({
      code: 'UNAUTHORIZED',
      message: `Kroger refused the grant (${detail ?? `HTTP ${status}`}): run link_kroger_account in MealForge to link the account again`,
    });
  }
  if (reLink) {
    return new TRPCError({
      code: 'BAD_GATEWAY',
      message: `Kroger answered HTTP ${status} on the token endpoint: retry shortly`,
    });
  }
  if (status === 401 || status === 403) {
    return new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'Kroger rejected the app credentials: set KROGER_CLIENT_ID and KROGER_CLIENT_SECRET in your environment, then restart',
    });
  }
  return new TRPCError({
    code: 'BAD_GATEWAY',
    message: `Kroger answered HTTP ${status} on the token endpoint: retry shortly`,
  });
}

function basicAuth(config: KrogerConfig): string {
  return `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')}`;
}

export type TokenGrantResult =
  | { status: 'ok'; tokens: KrogerTokenResponse }
  /** The stored refresh token / code is dead: the row must go. */
  | { status: 'dead'; error: TRPCError }
  | { status: 'retry'; error: TRPCError };

/**
 * POST the token endpoint for a user grant. Authorization-code and refresh
 * grants both authenticate the app with HTTP Basic and never log the body.
 * A refusal is returned as a value so callers branch instead of catching.
 */
export async function postUserToken(options: {
  config: KrogerConfig;
  fetch: typeof fetch;
  body: Record<string, string>;
  reLinkOnFail: boolean;
}): Promise<TokenGrantResult> {
  const response = await options.fetch(
    `${options.config.baseUrl.replace(/\/+$/, '')}/connect/oauth2/token`,
    {
      method: 'POST',
      headers: {
        authorization: basicAuth(options.config),
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams(options.body).toString(),
    },
  );
  if (!response.ok) {
    // Only a genuine grant refusal kills the chain (spec §5: 400 invalid_grant).
    // 429 and 5xx leave the row intact: the stored token is still good.
    const dead =
      options.reLinkOnFail &&
      (response.status === 400 || response.status === 401 || response.status === 403);
    // Kroger's own error code/description are not secret and are the only way
    // to tell invalid_grant (dead link) from invalid_client (setup error).
    const detail = await response
      .json()
      .then((body: unknown) => {
        const err = (body as { error?: unknown; error_description?: unknown }) ?? {};
        const parts = [err.error, err.error_description].filter(
          (part): part is string => typeof part === 'string' && part.length > 0,
        );
        return parts.length > 0 ? parts.join(': ') : undefined;
      })
      .catch(() => undefined);
    return {
      status: dead ? 'dead' : 'retry',
      error: tokenRequestError(response.status, options.reLinkOnFail, dead, detail),
    };
  }

  const parsed = tokenResponseSchema.safeParse(await response.json());
  if (!parsed.success) {
    return {
      status: 'retry',
      error: new TRPCError({
        code: 'BAD_GATEWAY',
        message: 'Kroger returned a token response in an unexpected shape: retry shortly',
      }),
    };
  }
  if (parsed.data.refresh_token === undefined) {
    return {
      status: 'dead',
      error: new TRPCError({
        code: 'BAD_GATEWAY',
        message:
          'Kroger returned no refresh token: run link_kroger_account again so the account can be refreshed',
      }),
    };
  }
  return {
    status: 'ok',
    tokens: {
      access_token: parsed.data.access_token,
      refresh_token: parsed.data.refresh_token,
      expires_in: parsed.data.expires_in,
      token_type: 'bearer',
      scope: parsed.data.scope ?? '',
    },
  };
}

export interface UserTokens {
  accessToken(): Promise<string>;
  /** Spec §5: one forced refresh after a 401 from a resource call. */
  accessTokenAfter401(stale: string): Promise<string>;
  unlink(): void;
  describe(): AccountDescription | null;
}

export function createAccount(options: {
  db: Db;
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  now: () => number;
  config?: KrogerConfig;
}): UserTokens {
  const store = createAccountStore(options);
  const configOf = (): KrogerConfig => options.config ?? readKrogerConfig(options.env);
  let inflight: Promise<string> | null = null;

  async function requestRefresh(): Promise<string> {
    const account = store.load();
    if (account === null) throw unlinked();

    const grant = await postUserToken({
      config: configOf(),
      fetch: options.fetch,
      body: { grant_type: 'refresh_token', refresh_token: account.refreshToken },
      reLinkOnFail: true,
    });
    if (grant.status !== 'ok') {
      // A rejected refresh kills the chain: delete the row so every later call
      // reports "link again" instead of retrying a dead token.
      if (grant.status === 'dead') store.clear();
      throw grant.error;
    }

    // Persist from every token response before returning: the old refresh
    // token is dead the moment Kroger answers.
    store.save({
      accessToken: grant.tokens.access_token,
      refreshToken: grant.tokens.refresh_token,
      expiresAt: options.now() + grant.tokens.expires_in * 1000,
      scope: grant.tokens.scope,
    });
    return grant.tokens.access_token;
  }

  function refresh(): Promise<string> {
    inflight ??= requestRefresh().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  return {
    async accessToken(): Promise<string> {
      const account = store.load();
      if (account === null) throw unlinked();
      if (options.now() < account.expiresAt - REFRESH_WINDOW_MS) return account.accessToken;
      return refresh();
    },

    async accessTokenAfter401(stale: string): Promise<string> {
      const account = store.load();
      if (account === null) throw unlinked();
      if (account.accessToken !== stale) return account.accessToken;
      return refresh();
    },

    unlink(): void {
      store.clear();
    },

    describe: store.describe,
  };
}

/** Exchange the callback's `code` and store the account; never logs the code. */
export async function exchangeCode(options: {
  db: Db;
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  now: () => number;
  config: KrogerConfig;
  code: string;
}): Promise<void> {
  const store = createAccountStore(options);
  const grant = await postUserToken({
    config: options.config,
    fetch: options.fetch,
    body: {
      grant_type: 'authorization_code',
      code: options.code,
      redirect_uri: options.config.redirectUri,
    },
    reLinkOnFail: true,
  });
  if (grant.status !== 'ok') throw grant.error;
  store.save({
    accessToken: grant.tokens.access_token,
    refreshToken: grant.tokens.refresh_token,
    expiresAt: options.now() + grant.tokens.expires_in * 1000,
    scope: grant.tokens.scope,
  });
}

export type { StoredAccount };
