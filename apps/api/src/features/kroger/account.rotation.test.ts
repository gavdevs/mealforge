// Specs: docs/kroger-integration-spec.md §5 (refresh window, single-flight,
// invalid_grant) and §12.7 — refresh tokens rotate on every refresh, so two
// writers would kill the chain.
//
// Real SQLite; the HTTP boundary is faked.
import { beforeEach, describe, expect, it } from 'vitest';

import { createDb, type Db, migrateDb } from '../../db/client';
import { krogerEnv, seedLinkedAccount } from './__fixtures__/account';
import { fakeKrogerFetch, formOf } from './__fixtures__/fakeFetch';
import { createAccount, exchangeCode } from './account';

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const MINUTE = 60 * 1000;

function testDb(): Db {
  const db = createDb(':memory:');
  migrateDb(db, new URL('../../db/migrations', import.meta.url).pathname);
  return db;
}

function messageOf(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => 'did not reject',
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
}

describe('user token lifecycle', () => {
  let db: Db;

  beforeEach(() => {
    db = testDb();
  });

  function manager(fake: ReturnType<typeof fakeKrogerFetch>) {
    return createAccount({ db, env: krogerEnv(), fetch: fake.fetch, now: () => NOW });
  }

  function expireNow(): void {
    db.$client.prepare('UPDATE kroger_account SET expires_at = ? WHERE id = 1').run(NOW - 1000);
  }

  it('refreshes inside the five-minute window and sends the stored refresh token', async () => {
    seedLinkedAccount(db, krogerEnv(), NOW);
    db.$client
      .prepare('UPDATE kroger_account SET expires_at = ? WHERE id = 1')
      .run(NOW + 4 * MINUTE);
    const fake = fakeKrogerFetch();

    const token = await manager(fake).accessToken();

    expect(token).toBe('synthetic-user-access-1');
    expect(fake.userTokenRequests()).toHaveLength(1);
    expect(formOf(fake.userTokenRequests()[0]).grant_type).toBe('refresh_token');
    expect(formOf(fake.userTokenRequests()[0]).refresh_token).toBe('synthetic-stored-refresh');
  });

  it('returns the stored access token outside the window without a token request', async () => {
    seedLinkedAccount(db, krogerEnv(), NOW);
    const fake = fakeKrogerFetch();

    expect(await manager(fake).accessToken()).toBe('synthetic-stored-access');
    expect(fake.userTokenRequests()).toHaveLength(0);
  });

  it('persists the rotated refresh token before the next call can use it', async () => {
    seedLinkedAccount(db, krogerEnv(), NOW);
    expireNow();
    const fake = fakeKrogerFetch();
    const tokens = manager(fake);

    await tokens.accessToken();
    expireNow();
    await tokens.accessToken();

    expect(fake.userTokenRequests()).toHaveLength(2);
    expect(formOf(fake.userTokenRequests()[1]).refresh_token).toBe('synthetic-user-refresh-1');
  });

  it('makes exactly one refresh request for concurrent callers', async () => {
    seedLinkedAccount(db, krogerEnv(), NOW);
    expireNow();
    const fake = fakeKrogerFetch();
    const tokens = manager(fake);

    const issued = await Promise.all([
      tokens.accessToken(),
      tokens.accessToken(),
      tokens.accessToken(),
    ]);

    expect(fake.userTokenRequests()).toHaveLength(1);
    expect(issued).toEqual([
      'synthetic-user-access-1',
      'synthetic-user-access-1',
      'synthetic-user-access-1',
    ]);
  });

  it('marks the account unlinked on invalid_grant and tells the user to re-link', async () => {
    seedLinkedAccount(db, krogerEnv(), NOW);
    expireNow();
    const fake = fakeKrogerFetch({ userTokenStatus: 400 });
    const tokens = manager(fake);

    const message = await messageOf(tokens.accessToken());

    expect(message).toContain('link_kroger_account');
    expect(message).not.toMatch(/\n\s+at /);
    expect(db.$client.prepare('SELECT * FROM kroger_account').get()).toBeUndefined();
    // never retried: one POST, then dead
    expect(fake.userTokenRequests()).toHaveLength(1);
    expect(await messageOf(tokens.accessToken())).toContain('link_kroger_account');
  });

  it('keeps the account when the token endpoint is rate-limited, and the failure is retryable', async () => {
    seedLinkedAccount(db, krogerEnv(), NOW);
    expireNow();
    const fake = fakeKrogerFetch({ userTokenStatus: 429 });
    const tokens = manager(fake);

    const message = await messageOf(tokens.accessToken());

    expect(message).toMatch(/retry|HTTP 429/i);
    expect(message).not.toContain('link_kroger_account');
    // a 429 is not invalid_grant: the row survives, so a later retry can refresh
    expect(db.$client.prepare('SELECT * FROM kroger_account').get()).toBeDefined();
    expect(await messageOf(tokens.accessToken())).toContain('429');

    const healthy = fakeKrogerFetch();
    const recovered = createAccount({
      db,
      env: krogerEnv(),
      fetch: healthy.fetch,
      now: () => NOW,
    });
    expect(await recovered.accessToken()).toBe('synthetic-user-access-1');
  });

  it('rejects an authorization-code grant that carries no refresh token', async () => {
    // spec §5: every link must be refreshable; a response without a refresh
    // token cannot survive the 30-minute access-token lifetime.
    const fake = fakeKrogerFetch({ userTokenWithoutRefresh: true });

    const message = await messageOf(
      exchangeCode({
        db,
        env: krogerEnv(),
        fetch: fake.fetch,
        now: () => NOW,
        config: {
          clientId: 'synthetic-id',
          clientSecret: 'synthetic-secret',
          redirectUri: 'http://localhost:3000/kroger/callback',
          baseUrl: 'https://api.kroger.test/v1',
        },
        code: 'synthetic-code',
      }),
    );

    expect(message).toContain('refresh token');
    expect(message).toContain('link_kroger_account');
    expect(fake.userTokenRequests()).toHaveLength(1);
    // nothing partially stored: the household is simply not linked
    expect(db.$client.prepare('SELECT * FROM kroger_account').get()).toBeUndefined();
  });

  it('forgets the cached access token on unlink and refuses to serve one', async () => {
    seedLinkedAccount(db, krogerEnv(), NOW);
    const fake = fakeKrogerFetch();
    const tokens = manager(fake);
    expect(await tokens.accessToken()).toBe('synthetic-stored-access');

    tokens.unlink();

    expect(await messageOf(tokens.accessToken())).toContain('link_kroger_account');
    expect(fake.userTokenRequests()).toHaveLength(0);
  });
});
